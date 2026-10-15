package tokens_test

// Issuer-side key rotation (§4.1, #995 item 2b.3), checked against internal/auth's verifier
// rather than against this package's own reading of a token: what a rotation has to preserve
// is that the *verifier* keeps accepting every token still inside its lifetime, and a test
// that only inspected the JWKS shape would pass a rotation that broke exactly that.

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/auth"
	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

const (
	rotationIssuer  = "cadre-api"
	rotationUserAud = "cadre-relay"
	rotationMachAud = "cadre-relay-uplink"
	rotationTTL     = 300 * time.Second
)

var (
	// Two generations of the signing key. Derived from sentences, like every other test key
	// in this service, so no private key material is committed.
	oldGeneration = sha256.Sum256([]byte("cadre-api rotation test: old generation"))
	newGeneration = sha256.Sum256([]byte("cadre-api rotation test: new generation"))
)

func rotationIssuerFor(t *testing.T, signer *tokens.Signer, now time.Time) *tokens.Issuer {
	t.Helper()
	issuer, err := tokens.NewIssuer(signer, tokens.IssuerConfig{
		Issuer:          rotationIssuer,
		UserAudience:    rotationUserAud,
		MachineAudience: rotationMachAud,
		AccessTokenTTL:  rotationTTL,
	})
	if err != nil {
		t.Fatalf("NewIssuer: %v", err)
	}
	tokens.SetIssuerClock(issuer, func() time.Time { return now })
	return issuer
}

func mint(t *testing.T, issuer *tokens.Issuer, sub string) string {
	t.Helper()
	token, err := issuer.IssueAccessToken(tokens.Principal{Kind: tokens.KindUser, ID: sub})
	if err != nil {
		t.Fatalf("IssueAccessToken: %v", err)
	}
	return token
}

// verifierOver is what a relay holding `published` looks like at instant `now`.
func verifierOver(t *testing.T, published tokens.JWKS, now time.Time) *auth.Verifier {
	t.Helper()
	keys, err := auth.NewKeySet(published)
	if err != nil {
		t.Fatalf("NewKeySet over %+v: %v", published.Keys, err)
	}
	verifier, err := auth.NewVerifier(auth.VerifierConfig{
		Keys:            keys,
		Issuer:          rotationIssuer,
		UserAudience:    rotationUserAud,
		MachineAudience: rotationMachAud,
		Now:             func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("NewVerifier: %v", err)
	}
	return verifier
}

func tokenKid(t *testing.T, token string) string {
	t.Helper()
	raw, err := base64.RawURLEncoding.DecodeString(strings.SplitN(token, ".", 2)[0])
	if err != nil {
		t.Fatalf("decode header: %v", err)
	}
	var header struct {
		Kid string `json:"kid"`
	}
	if err := json.Unmarshal(raw, &header); err != nil {
		t.Fatalf("unmarshal header: %v", err)
	}
	return header.Kid
}

func signatureVerifiesUnder(t *testing.T, token string, jwk tokens.JWK) bool {
	t.Helper()
	parts := strings.Split(token, ".")
	public, err := base64.RawURLEncoding.DecodeString(jwk.X)
	if err != nil {
		t.Fatalf("decode x: %v", err)
	}
	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		t.Fatalf("decode signature: %v", err)
	}
	return ed25519.Verify(ed25519.PublicKey(public), []byte(parts[0]+"."+parts[1]), signature)
}

// With two keys live, the active key alone signs: its `kid` is in every header, its public
// half verifies every signature, and the retiring key - published beside it - verifies none.
// A signer that picked the first published key, the last one, or whichever was configured
// most recently in some other sense would each fail one line here.
func TestRotatingSignerSignsOnlyWithTheActiveKid(t *testing.T) {
	signer, err := tokens.NewRotatingSigner(newGeneration[:], [][]byte{oldGeneration[:]})
	if err != nil {
		t.Fatalf("NewRotatingSigner: %v", err)
	}
	alone, err := tokens.NewSignerFromSeed(newGeneration[:])
	if err != nil {
		t.Fatalf("NewSignerFromSeed(new): %v", err)
	}
	old, err := tokens.NewSignerFromSeed(oldGeneration[:])
	if err != nil {
		t.Fatalf("NewSignerFromSeed(old): %v", err)
	}

	published := signer.JWKS().Keys
	if len(published) != 2 {
		t.Fatalf("published %d keys, want both generations: %+v", len(published), published)
	}
	active, retiring := published[0], published[1]
	if active != alone.JWKS().Keys[0] || retiring != old.JWKS().Keys[0] {
		t.Fatalf("published %+v, want the new generation first and then the old", published)
	}
	if signer.Kid() != active.Kid {
		t.Fatalf("Kid() = %q, want the active key's %q", signer.Kid(), active.Kid)
	}
	if got := signer.RetiringKids(); len(got) != 1 || got[0] != retiring.Kid {
		t.Fatalf("RetiringKids() = %v, want [%q]", got, retiring.Kid)
	}

	now := time.Unix(1767225600, 0).UTC()
	issuer := rotationIssuerFor(t, signer, now)
	for _, sub := range []string{"u-rotation-1", "u-rotation-2", "u-rotation-3"} {
		token := mint(t, issuer, sub)
		if kid := tokenKid(t, token); kid != active.Kid {
			t.Errorf("%s: header kid %q, want the active %q (retiring is %q)", sub, kid, active.Kid, retiring.Kid)
		}
		if !signatureVerifiesUnder(t, token, active) {
			t.Errorf("%s: signature does not verify under the active key", sub)
		}
		if signatureVerifiesUnder(t, token, retiring) {
			t.Errorf("%s: signature verifies under the retiring key, which must never sign", sub)
		}
		// And through the real verifier, selecting by kid out of the two-key set.
		principal, err := verifierOver(t, signer.JWKS(), now).Verify(context.Background(), token)
		if err != nil || principal.ID != sub {
			t.Errorf("%s: verifier over both keys answered %+v, %v", sub, principal, err)
		}
	}
}

// The overlap §4.1 requires: a token minted by the old key just before the switch is still
// accepted, at the last second of its lifetime, by a verifier holding the document published
// after the switch - and so is a token from the new key. The control case is what happens
// without the retiring key: the same old token, still unexpired, is refused, which is the
// outage this whole item exists to prevent. Once the lifetime has passed, the old token fails
// on `exp` whether or not its key is still published, which is why removing the retiring key
// after one lifetime (plus skew) loses nothing.
func TestRotationKeepsTheOldGenerationLiveAcrossATokenLifetime(t *testing.T) {
	beforeRotation, err := tokens.NewSignerFromSeed(oldGeneration[:])
	if err != nil {
		t.Fatalf("old signer: %v", err)
	}
	duringRotation, err := tokens.NewRotatingSigner(newGeneration[:], [][]byte{oldGeneration[:]})
	if err != nil {
		t.Fatalf("rotating signer: %v", err)
	}
	afterRotation, err := tokens.NewSignerFromSeed(newGeneration[:])
	if err != nil {
		t.Fatalf("new signer: %v", err)
	}

	mintedAt := time.Unix(1767225600, 0).UTC()
	rotatedAt := mintedAt.Add(time.Second)
	oldToken := mint(t, rotationIssuerFor(t, beforeRotation, mintedAt), "u-before")
	newToken := mint(t, rotationIssuerFor(t, duringRotation, rotatedAt), "u-after")
	if tokenKid(t, oldToken) == tokenKid(t, newToken) {
		t.Fatal("both tokens carry one kid; the rotation did not change the active key")
	}

	lastLiveSecond := mintedAt.Add(rotationTTL - time.Second)
	expired := mintedAt.Add(rotationTTL)

	for _, testCase := range []struct {
		name      string
		published tokens.JWKS
		at        time.Time
		token     string
		accept    bool
	}{
		{"old token, both generations published, still live", duringRotation.JWKS(), lastLiveSecond, oldToken, true},
		{"new token, both generations published", duringRotation.JWKS(), lastLiveSecond, newToken, true},
		{"old token, old key already dropped, still live (the outage)", afterRotation.JWKS(), lastLiveSecond, oldToken, false},
		{"old token past its lifetime, old key still published", duringRotation.JWKS(), expired, oldToken, false},
		{"new token after the old key is dropped", afterRotation.JWKS(), expired, newToken, true},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			_, err := verifierOver(t, testCase.published, testCase.at).Verify(context.Background(), testCase.token)
			if testCase.accept && err != nil {
				t.Fatalf("rejected: %v", err)
			}
			if !testCase.accept && err == nil {
				t.Fatal("accepted")
			}
		})
	}
}

func TestNewRotatingSignerRefusesAKeyThatIsNotRetiring(t *testing.T) {
	other := sha256.Sum256([]byte("cadre-api rotation test: a third generation"))
	for _, testCase := range []struct {
		name     string
		active   []byte
		retiring [][]byte
	}{
		{"retiring key is the active key", newGeneration[:], [][]byte{newGeneration[:]}},
		{"retiring key listed twice", newGeneration[:], [][]byte{oldGeneration[:], other[:], oldGeneration[:]}},
		{"retiring seed has the wrong length", newGeneration[:], [][]byte{oldGeneration[:31]}},
		{"active seed has the wrong length", newGeneration[:16], [][]byte{oldGeneration[:]}},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			if signer, err := tokens.NewRotatingSigner(testCase.active, testCase.retiring); err == nil {
				t.Fatalf("accepted; publishes %+v", signer.JWKS().Keys)
			}
		})
	}
}
