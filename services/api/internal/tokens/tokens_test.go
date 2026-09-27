package tokens

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"math"
	"strings"
	"testing"
	"time"
)

// testSeed is a throwaway seed for the unit tests below, distinct from the fixture's so that
// a test accidentally coupling to the fixture's key shows up as a failure.
var testSeed = sha256.Sum256([]byte("cadre-api unit test seed"))

func testSigner(t *testing.T) *Signer {
	t.Helper()
	signer, err := NewSignerFromSeed(testSeed[:])
	if err != nil {
		t.Fatalf("NewSignerFromSeed: %v", err)
	}
	return signer
}

// decodeToken splits a compact JWS and parses both JSON segments. Shared with the contract
// test. It deliberately does *not* verify - callers that care assert the signature
// separately, so that "parsed" and "authentic" cannot be confused at the call site.
func decodeToken(t *testing.T, token string) (header, Claims) {
	t.Helper()
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		t.Fatalf("token has %d segments, want 3", len(parts))
	}
	var h header
	var claims Claims
	rawHeader, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		t.Fatalf("decode header: %v", err)
	}
	if err := json.Unmarshal(rawHeader, &h); err != nil {
		t.Fatalf("parse header: %v", err)
	}
	rawClaims, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		t.Fatalf("decode claims: %v", err)
	}
	if err := json.Unmarshal(rawClaims, &claims); err != nil {
		t.Fatalf("parse claims: %v", err)
	}
	return h, claims
}

// verifyTokenSignature checks an Ed25519 signature over the first two segments, the way any
// verifier does. Used to prove the signing input is `header.payload` and nothing else - the
// one part of the JWS format a hand-rolled signer can get wrong in a way no Go-side parse
// would notice.
func verifyTokenSignature(t *testing.T, token string, publicKeyB64 string) bool {
	t.Helper()
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		t.Fatalf("token has %d segments, want 3", len(parts))
	}
	public, err := base64.RawURLEncoding.DecodeString(publicKeyB64)
	if err != nil {
		t.Fatalf("decode public key: %v", err)
	}
	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		t.Fatalf("decode signature: %v", err)
	}
	return ed25519.Verify(ed25519.PublicKey(public), []byte(parts[0]+"."+parts[1]), signature)
}

func TestSignerPublishesOnlyThePublicHalf(t *testing.T) {
	signer := testSigner(t)
	encoded, err := json.Marshal(signer.JWKS())
	if err != nil {
		t.Fatalf("marshal jwks: %v", err)
	}
	document := string(encoded)
	// The private scalar of an OKP JWK is `d`. The JWK struct has no such field, so this can
	// only fail if someone adds one - which is the point of asserting it on the serialized
	// document rather than on the type.
	if strings.Contains(document, `"d"`) {
		t.Errorf("jwks contains a private key member: %s", document)
	}
	// And the seed's bytes must not appear under any encoding.
	for _, encoding := range []*base64.Encoding{base64.RawURLEncoding, base64.StdEncoding} {
		if strings.Contains(document, encoding.EncodeToString(testSeed[:])) {
			t.Errorf("jwks leaks the signing seed: %s", document)
		}
	}
	key := signer.JWKS().Keys[0]
	if key.Kty != "OKP" || key.Crv != "Ed25519" || key.Alg != "EdDSA" || key.Use != "sig" {
		t.Errorf("unexpected key metadata: %+v", key)
	}
	// The published `x` must be the public half of the key that signs, not merely present.
	token, err := signer.signRaw(header{Alg: "EdDSA", Kid: signer.Kid()}, Claims{Sub: "u-1"})
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	if !verifyTokenSignature(t, token, key.X) {
		t.Error("the published key does not verify a token this signer produced")
	}
}

// The kid is a thumbprint, so it is a pure function of the key: same seed, same kid, in this
// process and in any other. That is the property that makes it impossible for a kid to name a
// key it did not come from.
func TestKidIsDerivedFromTheKey(t *testing.T) {
	first := testSigner(t)
	second := testSigner(t)
	if first.Kid() != second.Kid() {
		t.Errorf("same seed produced different kids: %q vs %q", first.Kid(), second.Kid())
	}
	otherSeed := sha256.Sum256([]byte("a different key entirely"))
	other, err := NewSignerFromSeed(otherSeed[:])
	if err != nil {
		t.Fatalf("NewSignerFromSeed: %v", err)
	}
	if other.Kid() == first.Kid() {
		t.Error("two different keys share a kid; rotation would be undetectable")
	}
	if first.Kid() != first.JWKS().Keys[0].Kid {
		t.Error("the kid in the header and the kid in the published key set disagree")
	}
	// RFC 7638 thumbprints are SHA-256, so 32 bytes base64url = 43 chars. A shorter value
	// would mean the canonical form was not what was hashed.
	if len(first.Kid()) != 43 {
		t.Errorf("kid is %d chars, want 43 (base64url of SHA-256)", len(first.Kid()))
	}
}

// The thumbprint's input must be the required members only, lexicographically ordered. The
// JWK struct's field order supplies that ordering, which makes it load-bearing rather than
// cosmetic - hence a test that would fail if someone tidied the struct.
func TestThumbprintUsesTheCanonicalRequiredMembers(t *testing.T) {
	signer := testSigner(t)
	key := signer.JWKS().Keys[0]
	canonical := `{"crv":"Ed25519","kty":"OKP","x":"` + key.X + `"}`
	sum := sha256.Sum256([]byte(canonical))
	if want := base64.RawURLEncoding.EncodeToString(sum[:]); want != signer.Kid() {
		t.Errorf("kid %q is not the RFC 7638 thumbprint %q of %s", signer.Kid(), want, canonical)
	}
	if _, err := thumbprint(JWK{Crv: "Ed25519", Kty: "OKP", X: key.X, Kid: "hand-written"}); err == nil {
		t.Error("thumbprint accepted optional members; the hashed form would not be canonical")
	}
}

// KeyThumbprint names a *machine's* key the way `kid` names this service's own: one definition
// of "the name of an Ed25519 key", applied to a key that lives in a database column rather than
// in a JWKS. The assertion is that it is the same computation - a bespoke `sha256(rawKey)` would
// pass a round-trip test and be incompatible with every JOSE tool.
func TestKeyThumbprintIsTheRFC7638ThumbprintOfTheStoredKey(t *testing.T) {
	// A machine's key as `public."Machine"."publicKey"` stores it: base64 with padding.
	public, _, err := ed25519.GenerateKey(strings.NewReader(strings.Repeat("machine key seed", 8)))
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	stored := MachineKeyEncoding.EncodeToString(public)

	got, err := KeyThumbprint(stored)
	if err != nil {
		t.Fatalf("KeyThumbprint: %v", err)
	}
	canonical := `{"crv":"Ed25519","kty":"OKP","x":"` + base64.RawURLEncoding.EncodeToString(public) + `"}`
	sum := sha256.Sum256([]byte(canonical))
	if want := base64.RawURLEncoding.EncodeToString(sum[:]); got != want {
		t.Errorf("thumbprint %q, want the RFC 7638 thumbprint %q of %s", got, want, canonical)
	}

	// Every one of these panics `ed25519.Verify` if it reaches it, which is why the length check
	// is in the decoder and not left to the caller. The empty string is the one that matters
	// most: it is what an absent database column reads as.
	for _, bad := range []string{
		"", "not base64!!", base64.RawURLEncoding.EncodeToString(public),
		MachineKeyEncoding.EncodeToString(public[:16]),
		MachineKeyEncoding.EncodeToString(append(append([]byte{}, public...), 0)),
	} {
		if _, err := KeyThumbprint(bad); err == nil {
			t.Errorf("thumbprinted %q, which is not a stored ed25519 public key", bad)
		}
	}
}

func TestNewSignerRejectsAWrongLengthSeed(t *testing.T) {
	// 64 bytes is the expanded Ed25519 private key - the plausible mistake, not a random one.
	for _, length := range []int{0, 16, 31, 33, 64} {
		if _, err := NewSignerFromSeed(make([]byte, length)); err == nil {
			t.Errorf("accepted a %d-byte seed", length)
		}
	}
}

func TestIssuerMintsWhatTheRelayExpects(t *testing.T) {
	signer := testSigner(t)
	fixedNow := time.Unix(1767225600, 0).UTC()
	issuer, err := NewIssuer(signer, IssuerConfig{
		Issuer:          "cadre-api",
		UserAudience:    "cadre-relay",
		MachineAudience: "cadre-relay-uplink",
		AccessTokenTTL:  300 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewIssuer: %v", err)
	}
	issuer.now = func() time.Time { return fixedNow }

	for _, testCase := range []struct {
		name      string
		principal Principal
		wantAud   string
		wantJKT   string
	}{
		{"user", Principal{Kind: KindUser, ID: "u-1"}, "cadre-relay", ""},
		{
			"machine",
			Principal{Kind: KindMachine, ID: "m-1", KeyThumbprint: "jkt-of-the-machine-key"},
			"cadre-relay-uplink",
			"jkt-of-the-machine-key",
		},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			token, err := issuer.IssueAccessToken(testCase.principal)
			if err != nil {
				t.Fatalf("IssueAccessToken: %v", err)
			}
			h, claims := decodeToken(t, token)
			if h.Alg != "EdDSA" {
				t.Errorf("alg %q, want EdDSA", h.Alg)
			}
			if h.Kid != signer.Kid() {
				t.Errorf("kid %q, want %q", h.Kid, signer.Kid())
			}
			if claims.Iss != "cadre-api" || claims.Sub != testCase.principal.ID {
				t.Errorf("iss/sub wrong: %+v", claims)
			}
			if claims.Aud != testCase.wantAud {
				t.Errorf("aud %v, want %q - a single audience for the kind, never both", claims.Aud, testCase.wantAud)
			}
			if claims.Kind != string(testCase.principal.Kind) {
				t.Errorf("kind %q, want %q", claims.Kind, testCase.principal.Kind)
			}
			if claims.Iat != fixedNow.Unix() || claims.Exp != fixedNow.Add(300*time.Second).Unix() {
				t.Errorf("iat/exp %d/%d do not span the configured 300s TTL", claims.Iat, claims.Exp)
			}
			if claims.Aze != nil {
				t.Errorf("aze %v: absent unless the principal carries one, which is every token today", *claims.Aze)
			}
			// The kind-keyed cnf rule of #153, asserted from both sides in one table: a machine
			// token carries the binding and a user token carries no `cnf` member at all.
			switch {
			case testCase.wantJKT == "" && claims.Cnf != nil:
				t.Errorf("cnf %+v on a user token: nothing verifies one", claims.Cnf)
			case testCase.wantJKT != "" && (claims.Cnf == nil || claims.Cnf.JKT != testCase.wantJKT):
				t.Errorf("cnf %+v, want jkt %q", claims.Cnf, testCase.wantJKT)
			}
			if !verifyTokenSignature(t, token, signer.JWKS().Keys[0].X) {
				t.Error("signature does not verify against the published key")
			}
		})
	}

	t.Run("aze is carried through when present", func(t *testing.T) {
		epoch := int64(41)
		token, err := issuer.IssueAccessToken(Principal{Kind: KindUser, ID: "u-1", Aze: &epoch})
		if err != nil {
			t.Fatalf("IssueAccessToken: %v", err)
		}
		_, claims := decodeToken(t, token)
		if claims.Aze == nil || *claims.Aze != epoch {
			t.Errorf("aze %v, want %d", claims.Aze, epoch)
		}
	})

	t.Run("refuses a kind the relay would reject", func(t *testing.T) {
		// Minting a token nobody can use is worse than failing: it succeeds, is handed to a
		// client, and fails at the far end with no attribution.
		for _, kind := range []Kind{"", "admin", "User", "machines"} {
			if _, err := issuer.IssueAccessToken(Principal{Kind: kind, ID: "u-1"}); err == nil {
				t.Errorf("minted a token for kind %q", kind)
			}
		}
	})

	t.Run("refuses an empty subject", func(t *testing.T) {
		if _, err := issuer.IssueAccessToken(Principal{Kind: KindUser}); err == nil {
			t.Error("minted a token that verifies as nobody")
		}
	})

	// The cnf pair of #153, refused at the mint rather than left for the relay. A machine token
	// with no binding is the replayable bearer credential the claim exists to abolish, and a
	// user token with one is a binding nothing checks.
	t.Run("refuses a machine principal with no key thumbprint", func(t *testing.T) {
		if _, err := issuer.IssueAccessToken(Principal{Kind: KindMachine, ID: "m-1"}); err == nil {
			t.Error("minted an unbound machine token; a stolen one would replay from any host")
		}
	})

	t.Run("refuses a user principal carrying a key thumbprint", func(t *testing.T) {
		if _, err := issuer.IssueAccessToken(
			Principal{Kind: KindUser, ID: "u-1", KeyThumbprint: "jkt"},
		); err == nil {
			t.Error("minted a user token with a cnf nothing verifies")
		}
	})

	/*
		The verifier is JavaScript and reads `aze` through `Number.isSafeInteger`, treating
		anything outside that range as *absent*. So an epoch Go can represent but JS cannot is
		a token that is well-formed, correctly signed, and silently unusable: for a principal
		with a floor it is rejected, and for one without, its epoch vanishes. The bound belongs
		at the issuer, where the failure is attributable, rather than in the other language as
		a bare null.
	*/
	t.Run("refuses an aze the JavaScript verifier could not read", func(t *testing.T) {
		for _, epoch := range []int64{MaxAze + 1, 1 << 60, -1, math.MinInt64, math.MaxInt64} {
			value := epoch
			if _, err := issuer.IssueAccessToken(Principal{Kind: KindUser, ID: "u-1", Aze: &value}); err == nil {
				t.Errorf("minted a token with aze %d", epoch)
			}
		}
		// Controls, including both ends of the usable range.
		for _, epoch := range []int64{0, 1, MaxAze} {
			value := epoch
			if _, err := issuer.IssueAccessToken(Principal{Kind: KindUser, ID: "u-1", Aze: &value}); err != nil {
				t.Errorf("refused a usable aze %d: %v", epoch, err)
			}
		}
	})
}

// `ed25519.Sign` panics on a wrong-length key instead of returning an error, and `new(Signer)`
// is a non-nil Signer holding no key - reachable from any package that can name the type. So
// the check belongs in the constructor, where it is a startup error, not in a request handler.
func TestNewIssuerRefusesASignerThatWouldPanicOnUse(t *testing.T) {
	valid := IssuerConfig{
		Issuer:          "cadre-api",
		UserAudience:    "cadre-relay",
		MachineAudience: "cadre-relay-uplink",
		AccessTokenTTL:  300 * time.Second,
	}
	if _, err := NewIssuer(new(Signer), valid); err == nil {
		t.Error("accepted a zero Signer; IssueAccessToken would panic inside ed25519.Sign")
	}
	if _, err := NewIssuer(testSigner(t), valid); err != nil {
		t.Errorf("control: rejected a real signer: %v", err)
	}
}

func TestNewIssuerRefusesAnUnusablePolicy(t *testing.T) {
	signer := testSigner(t)
	valid := IssuerConfig{
		Issuer:          "cadre-api",
		UserAudience:    "cadre-relay",
		MachineAudience: "cadre-relay-uplink",
		AccessTokenTTL:  300 * time.Second,
	}
	if _, err := NewIssuer(signer, valid); err != nil {
		t.Fatalf("rejected a valid policy: %v", err)
	}
	if _, err := NewIssuer(nil, valid); err == nil {
		t.Error("accepted a nil signer")
	}
	for name, mutate := range map[string]func(*IssuerConfig){
		"no issuer":          func(c *IssuerConfig) { c.Issuer = "" },
		"no user audience":   func(c *IssuerConfig) { c.UserAudience = "" },
		"no machine audienc": func(c *IssuerConfig) { c.MachineAudience = "" },
		"equal audiences":    func(c *IssuerConfig) { c.MachineAudience = c.UserAudience },
		"zero ttl":           func(c *IssuerConfig) { c.AccessTokenTTL = 0 },
		"negative ttl":       func(c *IssuerConfig) { c.AccessTokenTTL = -time.Second },
	} {
		config := valid
		mutate(&config)
		if _, err := NewIssuer(signer, config); err == nil {
			t.Errorf("accepted a policy with %s", name)
		}
	}
}

// #869: the device binding is a user-token claim, and it travels as a pair.
func TestTheDeviceBindingIsAUserClaimAndAPair(t *testing.T) {
	issuer, err := NewIssuer(testSigner(t), IssuerConfig{
		Issuer: "cadre-api", UserAudience: "cadre-relay", MachineAudience: "cadre-relay-uplink",
		AccessTokenTTL: 300 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewIssuer: %v", err)
	}
	zero := int64(0)
	for name, principal := range map[string]Principal{
		"machine": {Kind: KindMachine, ID: "m", KeyThumbprint: "jkt", DeviceID: "d", DeviceAze: &zero},
		"no-dze":  {Kind: KindUser, ID: "u", DeviceID: "d"},
		"no-did":  {Kind: KindUser, ID: "u", DeviceAze: &zero},
	} {
		if _, err := issuer.IssueAccessToken(principal); err == nil {
			t.Errorf("%s: minted a token with a malformed device binding", name)
		}
	}
	if _, err := issuer.IssueAccessToken(Principal{Kind: KindUser, ID: "u", DeviceID: "d", DeviceAze: &zero}); err != nil {
		t.Errorf("a well-formed device binding was refused: %v", err)
	}
}
