package altcha

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"testing"
	"time"
)

var testKey = []byte("0123456789abcdef0123456789abcdef")

func isExpired(err error) bool { return errors.Is(err, ErrExpired) }

// solve is the client's half, reproduced here so a round trip can be asserted without a
// browser. It is the whole of what the worker in packages/client does: hash the salt with
// each candidate in turn until the digest matches.
func solve(t *testing.T, c Challenge) string {
	t.Helper()
	for n := int64(0); n <= c.MaxNumber; n++ {
		sum := sha256.Sum256([]byte(c.Salt + fmt.Sprint(n)))
		if hex.EncodeToString(sum[:]) == c.Challenge {
			payload, err := json.Marshal(map[string]any{
				"algorithm": c.Algorithm,
				"challenge": c.Challenge,
				"number":    n,
				"salt":      c.Salt,
				"signature": c.Signature,
			})
			if err != nil {
				t.Fatalf("marshalling the solution: %v", err)
			}
			return base64.StdEncoding.EncodeToString(payload)
		}
	}
	t.Fatalf("no solution at or below maxNumber=%d", c.MaxNumber)
	return ""
}

func TestASolvedChallengeVerifies(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	challenge, err := NewChallenge(testKey, 1000, now.Add(10*time.Minute), bytes.NewReader(bytes.Repeat([]byte{7}, 64)))
	if err != nil {
		t.Fatalf("creating the challenge: %v", err)
	}

	solution, err := Verify(solve(t, challenge), testKey, now)
	if err != nil {
		t.Fatalf("verifying a correct solution: %v", err)
	}
	if solution.Salt != challenge.Salt {
		t.Errorf("salt %q, want the challenge's %q", solution.Salt, challenge.Salt)
	}
}

// The three details §7.2 of the design calls out as easy to get wrong. They are asserted
// against the format rather than against this implementation's own output, because "it
// round-trips with itself" is exactly the property a wrong-but-consistent implementation
// also has.
func TestTheWireFormatMatchesAltchaV1(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	expires := now.Add(10 * time.Minute)
	challenge, err := NewChallenge(testKey, 1000, expires, bytes.NewReader(bytes.Repeat([]byte{7}, 64)))
	if err != nil {
		t.Fatalf("creating the challenge: %v", err)
	}

	if challenge.Algorithm != "SHA-256" {
		t.Errorf("algorithm %q, want SHA-256", challenge.Algorithm)
	}

	// `maxnumber`, lower-case n. The reference implementation
	// (altcha-org/altcha-lib, dist/cjs/v1/types.d.ts) spells the `Challenge` field that way,
	// and the official widget reads that spelling; only `ChallengeOptions` accepts `maxNumber`
	// as an alias, which is how the camel-case version gets mistaken for the wire name. A
	// challenge carrying the wrong one is solvable only by a client that guesses the bound.
	encoded, err := json.Marshal(challenge)
	if err != nil {
		t.Fatalf("marshalling the challenge: %v", err)
	}
	var onTheWire map[string]any
	if err := json.Unmarshal(encoded, &onTheWire); err != nil {
		t.Fatalf("unmarshalling the challenge: %v", err)
	}
	if _, ok := onTheWire["maxnumber"]; !ok {
		t.Errorf("challenge fields %v, want a lower-case \"maxnumber\"", keysOf(onTheWire))
	}
	if _, ok := onTheWire["maxNumber"]; ok {
		t.Errorf("challenge carries \"maxNumber\"; the v1 wire name is \"maxnumber\"")
	}
	// The salt carries its own expiry and always ends in the delimiter, which is upstream's
	// guard against a second parameter being spliced onto the end of the first.
	wantPrefix := fmt.Sprintf("?expires=%d&", expires.Unix())
	if !strings.HasSuffix(challenge.Salt, wantPrefix) {
		t.Errorf("salt %q, want it to end %q", challenge.Salt, wantPrefix)
	}
	if !strings.HasSuffix(challenge.Salt, "&") {
		t.Errorf("salt %q does not end in the delimiter", challenge.Salt)
	}

	// The digest is over the *final* salt (delimiter included) concatenated with the decimal
	// number -- not over the salt's random prefix, and not over a binary number.
	var number int64 = -1
	for n := int64(0); n <= challenge.MaxNumber; n++ {
		sum := sha256.Sum256([]byte(challenge.Salt + fmt.Sprint(n)))
		if hex.EncodeToString(sum[:]) == challenge.Challenge {
			number = n
			break
		}
	}
	if number < 0 {
		t.Fatalf("challenge %q is not the digest of its own salt and any number in range", challenge.Challenge)
	}

	// The HMAC is over the hex challenge *string's* bytes, not over the raw digest.
	mac := hmac.New(sha256.New, testKey)
	mac.Write([]byte(challenge.Challenge))
	if want := hex.EncodeToString(mac.Sum(nil)); challenge.Signature != want {
		t.Errorf("signature %q, want %q (hmac over the hex challenge string)", challenge.Signature, want)
	}
}

func TestVerifyRefusesATamperedPayload(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	challenge, err := NewChallenge(testKey, 1000, now.Add(10*time.Minute), bytes.NewReader(bytes.Repeat([]byte{7}, 64)))
	if err != nil {
		t.Fatalf("creating the challenge: %v", err)
	}
	good := solve(t, challenge)

	tamper := func(t *testing.T, mutate func(map[string]any)) string {
		t.Helper()
		raw, err := base64.StdEncoding.DecodeString(good)
		if err != nil {
			t.Fatalf("decoding the good payload: %v", err)
		}
		var fields map[string]any
		if err := json.Unmarshal(raw, &fields); err != nil {
			t.Fatalf("unmarshalling the good payload: %v", err)
		}
		mutate(fields)
		out, err := json.Marshal(fields)
		if err != nil {
			t.Fatalf("re-marshalling: %v", err)
		}
		return base64.StdEncoding.EncodeToString(out)
	}

	cases := map[string]func(map[string]any){
		// The number is the work. A wrong one is the whole attack.
		"a different number": func(f map[string]any) { f["number"] = float64(999999) },
		// A forged challenge the attacker did compute the digest for, but cannot sign.
		"a self-issued challenge": func(f map[string]any) {
			salt := "deadbeefdeadbeefdeadbeef?expires=1700000600&"
			sum := sha256.Sum256([]byte(salt + "0"))
			f["salt"] = salt
			f["challenge"] = hex.EncodeToString(sum[:])
			f["number"] = float64(0)
		},
		"a mangled signature": func(f map[string]any) { f["signature"] = strings.Repeat("0", 64) },
		// SHA-1 is a legal altcha algorithm and a weaker one; this implementation serves only
		// SHA-256, so naming another must be a refusal rather than a downgrade.
		"a downgraded algorithm": func(f map[string]any) { f["algorithm"] = "SHA-1" },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			if _, err := Verify(tamper(t, mutate), testKey, now); err == nil {
				t.Fatal("a tampered payload verified")
			}
		})
	}
}

func TestVerifyRefusesAnExpiredSolution(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	challenge, err := NewChallenge(testKey, 1000, now.Add(10*time.Minute), bytes.NewReader(bytes.Repeat([]byte{7}, 64)))
	if err != nil {
		t.Fatalf("creating the challenge: %v", err)
	}
	payload := solve(t, challenge)

	// One second past the expiry the salt itself carries. Upstream's Go library answers an
	// empty payload and a nil error here, so a caller cannot tell expiry from mismatch; this
	// one is required to say which, because "your challenge went stale, here is a fresh one"
	// and "your solution is wrong" are different things to put in front of a user.
	if _, err := Verify(payload, testKey, now.Add(10*time.Minute+time.Second)); !isExpired(err) {
		t.Fatalf("verifying past the expiry: %v, want an expiry error", err)
	}
}

func TestVerifyRefusesAnotherKeysChallenge(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	other := []byte("ffffffffffffffffffffffffffffffff")
	challenge, err := NewChallenge(other, 1000, now.Add(10*time.Minute), bytes.NewReader(bytes.Repeat([]byte{7}, 64)))
	if err != nil {
		t.Fatalf("creating the challenge: %v", err)
	}

	if _, err := Verify(solve(t, challenge), testKey, now); err == nil {
		t.Fatal("a challenge signed by another key verified")
	}
}

func TestVerifyRefusesMalformedInput(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	for name, payload := range map[string]string{
		"empty":                  "",
		"not base64":             "!!!!",
		"not json":               base64.StdEncoding.EncodeToString([]byte("nope")),
		"json but not an object": base64.StdEncoding.EncodeToString([]byte(`["nope"]`)),
		"missing fields":         base64.StdEncoding.EncodeToString([]byte(`{"algorithm":"SHA-256"}`)),
		"negative number":        base64.StdEncoding.EncodeToString([]byte(`{"algorithm":"SHA-256","challenge":"aa","number":-1,"salt":"x&","signature":"bb"}`)),
		"salt without expiry":    base64.StdEncoding.EncodeToString([]byte(`{"algorithm":"SHA-256","challenge":"aa","number":1,"salt":"x&","signature":"bb"}`)),
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := Verify(payload, testKey, now); err == nil {
				t.Fatal("a malformed payload verified")
			}
		})
	}
}

func TestNewChallengeRefusesAWeakKey(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	if _, err := NewChallenge([]byte("short"), 1000, now, bytes.NewReader(bytes.Repeat([]byte{7}, 64))); err == nil {
		t.Fatal("a five-byte hmac key was accepted")
	}
}

func keysOf(m map[string]any) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// The expiry is not signed, so the only thing keeping a client from granting itself an extra
// week is the chain through the digest: move `expires`, and the salt no longer produces the
// challenge the signature covers.
func TestTheExpiryCannotBeExtended(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	challenge, err := NewChallenge(testKey, 1000, now.Add(time.Minute), bytes.NewReader(bytes.Repeat([]byte{7}, 64)))
	if err != nil {
		t.Fatalf("creating the challenge: %v", err)
	}

	raw, err := base64.StdEncoding.DecodeString(solve(t, challenge))
	if err != nil {
		t.Fatalf("decoding: %v", err)
	}
	var fields map[string]any
	if err := json.Unmarshal(raw, &fields); err != nil {
		t.Fatalf("unmarshalling: %v", err)
	}
	// A year, in the salt the client controls, with the signed challenge left untouched.
	fields["salt"] = strings.Replace(
		challenge.Salt,
		fmt.Sprintf("expires=%d", now.Add(time.Minute).Unix()),
		fmt.Sprintf("expires=%d", now.Add(365*24*time.Hour).Unix()),
		1,
	)
	extended, err := json.Marshal(fields)
	if err != nil {
		t.Fatalf("re-marshalling: %v", err)
	}

	// Well past the real expiry, well inside the forged one.
	_, err = Verify(base64.StdEncoding.EncodeToString(extended), testKey, now.Add(time.Hour))
	if !errors.Is(err, ErrInvalid) {
		t.Fatalf("verifying an extended salt: %v, want ErrInvalid -- the digest binds the salt", err)
	}
}

// The property #170 is about: one HMAC key, two deployments, no shared proofs.
//
// Separation is by *key derivation* rather than by mixing the deployment name into the signed
// message. Both give the same answer; this one keeps sign() a function of (key, digest) and
// leaves the wire format untouched at the point where it is easiest to get wrong.
func TestAChallengeDoesNotCrossDeployments(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	shared := []byte("one-key-copied-into-two-deployments!!")

	production := DeriveKey(shared, "cadre-api")
	staging := DeriveKey(shared, "cadre-api-staging")

	challenge, err := NewChallenge(production, 1000, now.Add(10*time.Minute), bytes.NewReader(bytes.Repeat([]byte{7}, 64)))
	if err != nil {
		t.Fatalf("creating the challenge: %v", err)
	}
	solved := solve(t, challenge)

	if _, err := Verify(solved, production, now); err != nil {
		t.Fatalf("verifying against its own deployment: %v", err)
	}
	if _, err := Verify(solved, staging, now); err == nil {
		t.Fatal("a proof solved for production verified against staging on the same configured key")
	}
}

func TestDeriveKeyIsStableAndSeparating(t *testing.T) {
	shared := []byte("one-key-copied-into-two-deployments!!")

	if a, b := DeriveKey(shared, "x"), DeriveKey(shared, "x"); !bytes.Equal(a, b) {
		t.Error("the same key and issuer derived two different keys; challenges would not survive a restart")
	}
	if a, b := DeriveKey(shared, "x"), DeriveKey(shared, "y"); bytes.Equal(a, b) {
		t.Error("two issuers derived the same key")
	}
	// An empty issuer must not silently collapse to "no separation" -- config requires the
	// variable, so reaching here with one is a wire-up bug, and it should still be distinct.
	if a, b := DeriveKey(shared, ""), DeriveKey(shared, "x"); bytes.Equal(a, b) {
		t.Error("an empty issuer derived the same key as a named one")
	}

	// **The secret has to matter**, and every other assertion here passes without it.
	//
	// Vary only the issuer and `DeriveKey` could be `SHA-256(issuer)` -- no key involved at
	// all -- while the cross-deployment test, the wire-up test and everything above stay
	// green. The result would be a signing key computable by anyone who knows the deployment
	// name, which is the whole protection gone with the tests still passing. Review caught
	// this; it is the same decorative-test failure the empty-issuer line above guards against
	// from the other side.
	if a, b := DeriveKey(shared, "x"), DeriveKey([]byte("a-completely-different-configured-key"), "x"); bytes.Equal(a, b) {
		t.Error("two different configured keys derived the same key; the secret is not an input")
	}

	// And an unset key stays unset rather than becoming a key derived from public inputs.
	if got := DeriveKey(nil, "x"); got != nil {
		t.Errorf("derived %d bytes from no key; the gate must stay off", len(got))
	}
	if got := DeriveKey([]byte(""), "x"); got != nil {
		t.Errorf("derived %d bytes from an empty key; the gate must stay off", len(got))
	}
	if got := len(DeriveKey(shared, "x")); got != minKeyBytes {
		t.Errorf("derived key is %d bytes, want %d -- Verify's own floor", got, minKeyBytes)
	}
}
