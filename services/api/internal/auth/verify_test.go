package auth

import (
	"context"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

/*
The rules the shared contract fixture cannot state.

contract_test.go runs the corpus the relay runs, which is the important half. But that corpus
is produced by a Go *signer*, so three classes of token are missing from it by construction:

 1. Tokens no honest issuer emits -- a real HS256 JWS (the relay's own token, which this
    service must refuse because it holds no symmetric secret and never should), a `crit`
    header, a segment that is not canonical base64url, a token with the wrong number of
    segments.
 2. Rules this verifier deliberately holds *tighter* than the relay: a required `exp` and a
    non-empty `sub`. Both are noted where they are enforced.
 3. The failure mode that is not a rejection at all: the epoch floor being unreadable. The
    relay's `checkToken` swallows every throw into `null`, so a database outage there is
    indistinguishable from a forged token. Here it is a distinct error, because answering
    "your credential is invalid" to a whole fleet during a Postgres blip sends every operator
    hunting the wrong thing.

Every test below states the rule it kills. Each was watched to fail before the corresponding
check existed.
*/

// testKey is a fixed Ed25519 keypair for the hand-built tokens in this file. Derived from a
// sentence rather than a committed blob, matching internal/tokens' contract fixture.
func testKey(t *testing.T) (ed25519.PrivateKey, tokens.JWKS, *KeySet) {
	t.Helper()
	seed := sha256.Sum256([]byte("cadre-api verifier unit test seed v1"))
	signer, err := tokens.NewSignerFromSeed(seed[:])
	if err != nil {
		t.Fatalf("signer: %v", err)
	}
	jwks := signer.JWKS()
	keys, err := NewKeySet(jwks)
	if err != nil {
		t.Fatalf("key set: %v", err)
	}
	return ed25519.NewKeyFromSeed(seed[:]), jwks, keys
}

const (
	testIssuer   = "cadre-api"
	testUserAud  = "cadre-relay"
	testMachAud  = "cadre-relay-uplink"
	testNowUnix  = 1767312000
	testExpUnix  = 4102444800
	testSubject  = "u-unit-1"
	testMachSub  = "m-unit-1"
	testKindUser = "user"
)

func testNow() time.Time { return time.Unix(testNowUnix, 0).UTC() }

// newTestVerifier builds a verifier over the unit-test key with no epoch floors.
func newTestVerifier(t *testing.T, floor EpochFloor) *Verifier {
	t.Helper()
	_, _, keys := testKey(t)
	verifier, err := NewVerifier(VerifierConfig{
		Keys:            keys,
		Issuer:          testIssuer,
		UserAudience:    testUserAud,
		MachineAudience: testMachAud,
		Floor:           floor,
		Now:             testNow,
	})
	if err != nil {
		t.Fatalf("verifier: %v", err)
	}
	return verifier
}

func b64(raw []byte) string { return base64.RawURLEncoding.EncodeToString(raw) }

// signToken builds a compact JWS from arbitrary header and claim maps, so a test can express
// a token the issuer refuses to mint.
func signToken(t *testing.T, key ed25519.PrivateKey, header, claims map[string]any) string {
	t.Helper()
	encodedHeader, err := json.Marshal(header)
	if err != nil {
		t.Fatalf("marshal header: %v", err)
	}
	encodedClaims, err := json.Marshal(claims)
	if err != nil {
		t.Fatalf("marshal claims: %v", err)
	}
	signingInput := b64(encodedHeader) + "." + b64(encodedClaims)
	return signingInput + "." + b64(ed25519.Sign(key, []byte(signingInput)))
}

// validHeader and validClaims are the baseline every case below deviates from in one respect.
func validHeader(jwks tokens.JWKS) map[string]any {
	return map[string]any{"alg": "EdDSA", "typ": "JWT", "kid": jwks.Keys[0].Kid}
}

func validClaims() map[string]any {
	return map[string]any{
		"iss": testIssuer, "sub": testSubject, "aud": testUserAud,
		"kind": testKindUser, "iat": testNowUnix - 60, "exp": testExpUnix,
	}
}

// mustAccept proves the baseline verifies, so every rejection below is attributable to the
// single field it changed rather than to a broken baseline.
func TestBaselineTokenVerifies(t *testing.T) {
	key, jwks, _ := testKey(t)
	verifier := newTestVerifier(t, nil)
	principal, err := verifier.Verify(context.Background(),
		signToken(t, key, validHeader(jwks), validClaims()))
	if err != nil {
		t.Fatalf("the baseline token must verify: %v", err)
	}
	if principal.Kind != tokens.KindUser || principal.ID != testSubject {
		t.Errorf("principal %+v", principal)
	}
	if principal.Aze != nil {
		t.Errorf("aze %d surfaced for a token that carries none", *principal.Aze)
	}
}

// TestRejectsRelayHs256Token is the rule the task statement names directly: the relay's own
// symmetric tokens are not verifiable here and must not become verifiable. This service holds
// no shared secret, so the only correct answer is a clean rejection -- not a 500, and not an
// accept.
//
// The token below is a *real* HS256 JWS with a matching MAC, so it would verify against any
// service holding that secret. It is refused because `alg` is pinned and there is no
// symmetric code path to reach at all.
func TestRejectsRelayHs256Token(t *testing.T) {
	secret := []byte(strings.Repeat("a", 32)) // the relay's test secret shape
	header, _ := json.Marshal(map[string]any{"alg": "HS256", "typ": "JWT"})
	claims, _ := json.Marshal(validClaims())
	signingInput := b64(header) + "." + b64(claims)
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(signingInput))
	token := signingInput + "." + b64(mac.Sum(nil))

	if _, err := newTestVerifier(t, nil).Verify(context.Background(), token); err == nil {
		t.Fatal("accepted an HS256 token; this service holds no symmetric secret and must never be given one")
	}
}

// TestRejectsHeaderRules covers the protected header, one deviation per case.
func TestRejectsHeaderRules(t *testing.T) {
	key, jwks, _ := testKey(t)
	verifier := newTestVerifier(t, nil)

	cases := []struct {
		name   string
		rule   string
		mutate func(h map[string]any)
	}{
		{"alg-none", "alg is pinned to EdDSA, so the unsecured-JWS label disqualifies on sight",
			func(h map[string]any) { h["alg"] = "none" }},
		{"alg-lowercase", "the alg comparison is exact: `eddsa` is not `EdDSA`",
			func(h map[string]any) { h["alg"] = "eddsa" }},
		{"alg-missing", "a header with no alg selects no verifier",
			func(h map[string]any) { delete(h, "alg") }},
		{"kid-missing", "kid pins the rotation generation; a one-key set would otherwise resolve an unlabelled token",
			func(h map[string]any) { delete(h, "kid") }},
		{"kid-empty", "an empty kid names no key and must not fall through to `the only key`",
			func(h map[string]any) { h["kid"] = "" }},
		{"kid-unknown", "a kid naming no published key resolves to nothing",
			func(h map[string]any) { h["kid"] = "k-not-published" }},
		{"kid-not-a-string", "a non-string kid is a malformed header, not a lookup key",
			func(h map[string]any) { h["kid"] = 7 }},
		{"crit-present", "RFC 7515: an unrecognised `crit` extension must be refused rather than ignored",
			func(h map[string]any) { h["crit"] = []string{"exp"} }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			header := validHeader(jwks)
			tc.mutate(header)
			if _, err := verifier.Verify(context.Background(),
				signToken(t, key, header, validClaims())); err == nil {
				t.Fatalf("accepted the token: %s", tc.rule)
			}
		})
	}
}

// TestRejectsMalformedCompactSerialization covers the envelope rather than the claims.
func TestRejectsMalformedCompactSerialization(t *testing.T) {
	key, jwks, _ := testKey(t)
	verifier := newTestVerifier(t, nil)
	valid := signToken(t, key, validHeader(jwks), validClaims())
	parts := strings.Split(valid, ".")

	cases := []struct {
		name  string
		rule  string
		token string
	}{
		{"empty", "an empty credential is not a token", ""},
		{"two-segments", "a JWS is three segments; two is a truncated token",
			parts[0] + "." + parts[1]},
		{"four-segments", "a fourth segment is JWE shape or a splice; either way it is not this",
			valid + "." + parts[2]},
		{"empty-signature", "the unsecured-JWS shape of RFC 7515, with the signature removed",
			parts[0] + "." + parts[1] + "."},
		{"padded-base64", "base64url in a JWS is unpadded; `=` is not in the alphabet",
			b64Padded(parts[0]) + "." + parts[1] + "." + parts[2]},
		{"non-canonical-payload", "two encodings of the same bytes would be two spellings of one token",
			parts[0] + "." + nonCanonical(t, parts[1]) + "." + parts[2]},
		// The signature segment is the one that isolates the canonical-encoding rule. A
		// re-spelled *header* or *payload* changes the signing input, so the signature check
		// refuses it anyway and the rule is untested; the signature segment is not part of the
		// signing input, so its slack bits decode to the same 64 bytes and `ed25519.Verify`
		// is perfectly happy. Without decodeSegment's canonicity check this token verifies,
		// and one credential has several spellings -- which matters to anything that logs,
		// rate-limits or deduplicates by token string. Found by mutation testing: the
		// payload-side case above survived deleting the check.
		{"non-canonical-signature", "a token must have exactly one spelling",
			parts[0] + "." + parts[1] + "." + nonCanonical(t, parts[2])},
		{"signature-flipped", "the signature is checked, not merely parsed",
			parts[0] + "." + parts[1] + "." + flipLastByte(t, parts[2])},
		{"whitespace", "a token is the exact bytes that were signed",
			" " + valid},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := verifier.Verify(context.Background(), tc.token); err == nil {
				t.Fatalf("accepted the token: %s", tc.rule)
			}
		})
	}
}

// TestRejectsClaimRules covers the payload, one deviation per case.
func TestRejectsClaimRules(t *testing.T) {
	key, jwks, _ := testKey(t)
	verifier := newTestVerifier(t, nil)

	cases := []struct {
		name   string
		rule   string
		mutate func(c map[string]any)
	}{
		{"iss-wrong", "iss is pinned; another issuer that borrowed the key set must not verify",
			func(c map[string]any) { c["iss"] = "cadre-api-staging" }},
		{"iss-missing", "an absent iss is not the pinned iss",
			func(c map[string]any) { delete(c, "iss") }},
		{"sub-empty", "an empty subject verifies as nobody, which is worse than not verifying",
			func(c map[string]any) { c["sub"] = "" }},
		{"sub-missing", "no subject, no principal",
			func(c map[string]any) { delete(c, "sub") }},
		{"sub-not-a-string", "a numeric sub is not an account id",
			func(c map[string]any) { c["sub"] = 7 }},
		{"kind-unknown", `kind is exactly "user" or "machine"`,
			func(c map[string]any) { c["kind"] = "admin" }},
		{"kind-wrong-case", "the kind guard is exact, not case-insensitive",
			func(c map[string]any) { c["kind"] = "User" }},
		{"kind-missing", "a token with no kind names no principal type",
			func(c map[string]any) { delete(c, "kind") }},
		{"aud-wrong", "aud is pinned to this service's two audiences",
			func(c map[string]any) { c["aud"] = "cadre-web" }},
		{"aud-missing", "an absent audience satisfies neither audience",
			func(c map[string]any) { delete(c, "aud") }},
		{"aud-both", "carrying both audiences satisfies every `is this mine` check at once",
			func(c map[string]any) { c["aud"] = []string{testUserAud, testMachAud} }},
		{"aud-user-token-with-uplink", "the audience is kind-keyed, from the user side",
			func(c map[string]any) { c["aud"] = testMachAud }},
		{"aud-machine-token-with-user", "the audience is kind-keyed, from the machine side",
			func(c map[string]any) { c["kind"] = "machine"; c["sub"] = testMachSub }},
		{"aud-empty-array", "an empty audience list contains neither audience",
			func(c map[string]any) { c["aud"] = []string{} }},
		{"aud-not-a-string", "an audience that is neither a string nor a list of strings is malformed",
			func(c map[string]any) { c["aud"] = 7 }},
		{"exp-missing", "every token this service mints carries exp; one that does not is not one of ours",
			func(c map[string]any) { delete(c, "exp") }},
		{"exp-past", "exp is the only bound on a stolen bearer token until proof-of-possession lands",
			func(c map[string]any) { c["exp"] = testNowUnix - 1 }},
		{"exp-exactly-now", "exp is exclusive: a token is dead at its expiry instant, matching jose",
			func(c map[string]any) { c["exp"] = testNowUnix }},
		{"exp-not-a-number", "a string exp is the interop bug the cross-language fixture exists to catch",
			func(c map[string]any) { c["exp"] = "4102444800" }},
		{"nbf-future", "a token that is not yet valid is not valid",
			func(c map[string]any) { c["nbf"] = testNowUnix + 60 }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			claims := validClaims()
			tc.mutate(claims)
			if _, err := verifier.Verify(context.Background(),
				signToken(t, key, validHeader(jwks), claims)); err == nil {
				t.Fatalf("accepted the token: %s", tc.rule)
			}
		})
	}
}

// TestRejectsJSONNameConfusion is the parser-differential class, found by an independent review
// and then measured rather than argued.
//
// Go's `encoding/json` matches struct field names **case-insensitively** when no exact match
// was used, and applies matches in document order so a later one wins. JavaScript property
// lookup is exact. Decoding into a struct therefore made these two languages read *different
// claims out of the same signed bytes*:
//
//	{"alg":"HS256","ALG":"EdDSA"}          -> Go: EdDSA (verified!)   relay: HS256 (rejected)
//	{"kind":"machine","KIND":"user"}       -> Go: user (a product route!) relay: machine
//	{"KIND":"user"}                        -> Go: user               relay: undefined (rejected)
//
// The second is the confused deputy §4.1 exists to prevent, arriving through the JSON decoder
// rather than through a missing check. None of it is reachable today -- a token has to be
// signed by this service's key, and tokens.IssueAccessToken marshals a fixed struct that cannot
// emit a duplicate or oddly-cased name -- so this is hardening, not an incident. It is fixed
// anyway, because "not reachable" is a property of the current issuer rather than of the
// verifier, and because the whole point of the cross-language contract is that the two
// implementations read one token the same way.
//
// The fix is exact-name extraction from a decoded JSON object; the tests below are what stop it
// regressing into a struct decode.
func TestRejectsJSONNameConfusion(t *testing.T) {
	key, jwks, _ := testKey(t)
	verifier := newTestVerifier(t, nil)

	// Built by hand: signToken takes maps, and a Go map cannot hold two keys differing only in
	// case *and* preserve their order, so the JSON is written out literally.
	sign := func(header, claims string) string {
		signingInput := b64([]byte(header)) + "." + b64([]byte(claims))
		return signingInput + "." + b64(ed25519.Sign(key, []byte(signingInput)))
	}
	kid := jwks.Keys[0].Kid
	goodHeader := `{"alg":"EdDSA","typ":"JWT","kid":"` + kid + `"}`
	goodClaims := `{"iss":"` + testIssuer + `","sub":"` + testSubject + `","aud":"` + testUserAud +
		`","kind":"user","exp":` + "4102444800" + `}`

	cases := []struct {
		name   string
		rule   string
		header string
		claims string
	}{
		{"alg-shadowed-by-uppercase",
			"an HS256 token the relay refuses must not become EdDSA here",
			`{"alg":"HS256","ALG":"EdDSA","typ":"JWT","kid":"` + kid + `"}`, goodClaims},
		{"kid-shadowed-by-uppercase",
			"the kid that selects the key must be the one the relay reads",
			`{"alg":"EdDSA","kid":"","KID":"` + kid + `"}`, goodClaims},
		{"kind-shadowed-by-uppercase",
			"a machine token must not become a user token: this is the confused deputy of §4.1",
			goodHeader,
			`{"iss":"` + testIssuer + `","sub":"` + testMachSub + `","aud":"` + testUserAud +
				`","kind":"machine","KIND":"user","exp":4102444800}`},
		{"kind-only-uppercase",
			"a token with no lowercase kind names no principal type",
			goodHeader,
			`{"iss":"` + testIssuer + `","sub":"` + testSubject + `","aud":"` + testUserAud +
				`","KIND":"user","exp":4102444800}`},
		{"sub-only-uppercase", "a token with no lowercase sub names nobody",
			goodHeader,
			`{"iss":"` + testIssuer + `","SUB":"` + testSubject + `","aud":"` + testUserAud +
				`","kind":"user","exp":4102444800}`},
		{"iss-only-uppercase", "the pinned iss is the lowercase claim",
			goodHeader,
			`{"ISS":"` + testIssuer + `","sub":"` + testSubject + `","aud":"` + testUserAud +
				`","kind":"user","exp":4102444800}`},
		{"exp-only-uppercase", "an uppercase EXP is not an expiry",
			goodHeader,
			`{"iss":"` + testIssuer + `","sub":"` + testSubject + `","aud":"` + testUserAud +
				`","kind":"user","EXP":4102444800}`},
		{"aud-shadowed-by-uppercase", "the audience that is checked is the lowercase claim",
			goodHeader,
			`{"iss":"` + testIssuer + `","sub":"` + testSubject + `","aud":"cadre-web","AUD":"` +
				testUserAud + `","kind":"user","exp":4102444800}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := verifier.Verify(context.Background(), sign(tc.header, tc.claims)); err == nil {
				t.Fatalf("accepted the token: %s", tc.rule)
			}
		})
	}

	// The baseline still verifies, so the cases above are attributable to the shadowing rather
	// than to a hand-built token that was never going to work.
	if _, err := verifier.Verify(context.Background(), sign(goodHeader, goodClaims)); err != nil {
		t.Fatalf("the hand-built baseline must verify: %v", err)
	}

	// Exact-name matching cuts both ways, and this is the direction that looks wrong and is not.
	//
	// `CRIT` is not `crit`. To jose it is an unrecognised header parameter with no defined
	// meaning, and RFC 7515 lets a verifier ignore those -- so the relay accepts this token, and
	// so must this. The struct decode used to *reject* it, by accident, via the same case-folding
	// that made the cases above unsafe: a divergence in the safe direction is still a divergence,
	// and "the relay accepted a token cadre-api refused" is a support ticket during a recovery.
	//
	// Deliberately asserted rather than left implied, because the obvious "harden it" instinct
	// here would re-introduce a difference between the two verifiers.
	oddlyCased := `{"alg":"EdDSA","typ":"JWT","kid":"` + kid + `","CRIT":["exp"],"Alg":"HS256"}`
	if _, err := verifier.Verify(context.Background(), sign(oddlyCased, goodClaims)); err != nil {
		t.Errorf("rejected a token carrying unrecognised header members the relay ignores: %v", err)
	}
}

// TestRejectsCritNull is the other half of the header extension rule.
//
// `crit: null` decoded into a `*json.RawMessage` sets the pointer to **nil** -- Go treats a JSON
// null as "set the pointer to zero" -- so a presence check on the pointer read it as absent.
// jose rejects it: `crit` present must be an array of strings. Another signed token that this
// verifier accepted and the relay refused.
func TestRejectsCritNull(t *testing.T) {
	key, jwks, _ := testKey(t)
	for _, crit := range []string{`null`, `[]`, `["exp"]`, `"exp"`, `0`} {
		t.Run(crit, func(t *testing.T) {
			header := `{"alg":"EdDSA","typ":"JWT","kid":"` + jwks.Keys[0].Kid + `","crit":` + crit + `}`
			claims := `{"iss":"` + testIssuer + `","sub":"` + testSubject + `","aud":"` + testUserAud +
				`","kind":"user","exp":4102444800}`
			signingInput := b64([]byte(header)) + "." + b64([]byte(claims))
			token := signingInput + "." + b64(ed25519.Sign(key, []byte(signingInput)))
			if _, err := newTestVerifier(t, nil).Verify(context.Background(), token); err == nil {
				t.Fatalf("accepted a header carrying crit:%s; this verifier implements no crit "+
					"extension, so any value of it must disqualify", crit)
			}
		})
	}
}

// TestRejectsANonObjectHeaderOrPayload: a JWS header and payload are JSON *objects*. An array
// or a bare string decoded into a struct would have failed anyway; decoded into a map it must
// still fail, and for a stated reason.
func TestRejectsANonObjectHeaderOrPayload(t *testing.T) {
	key, jwks, _ := testKey(t)
	verifier := newTestVerifier(t, nil)
	goodHeader := `{"alg":"EdDSA","typ":"JWT","kid":"` + jwks.Keys[0].Kid + `"}`
	goodClaims := `{"iss":"` + testIssuer + `","sub":"` + testSubject + `","aud":"` + testUserAud +
		`","kind":"user","exp":4102444800}`

	for _, tc := range []struct{ name, header, claims string }{
		{"header is an array", `["EdDSA"]`, goodClaims},
		{"header is null", `null`, goodClaims},
		{"header is a string", `"EdDSA"`, goodClaims},
		{"payload is an array", goodHeader, `["user"]`},
		{"payload is null", goodHeader, `null`},
		{"payload is a number", goodHeader, `7`},
		{"payload is not JSON", goodHeader, `{not json`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			signingInput := b64([]byte(tc.header)) + "." + b64([]byte(tc.claims))
			token := signingInput + "." + b64(ed25519.Sign(key, []byte(signingInput)))
			if _, err := verifier.Verify(context.Background(), token); err == nil {
				t.Fatal("accepted a token whose header or payload is not a JSON object")
			}
		})
	}
}

// TestAcceptsAudienceAsList pins the other half of the audience rule: `aud` may legitimately
// be a list, and a list holding only this kind's audience is fine. Without this the
// both-audiences rejection could be satisfied by refusing every list.
func TestAcceptsAudienceAsList(t *testing.T) {
	key, jwks, _ := testKey(t)
	claims := validClaims()
	claims["aud"] = []string{testUserAud}
	if _, err := newTestVerifier(t, nil).Verify(context.Background(),
		signToken(t, key, validHeader(jwks), claims)); err != nil {
		t.Fatalf("rejected a single-element audience list: %v", err)
	}
}

// testJKT stands in for the thumbprint of a machine's enrolment key. Its *shape* is irrelevant
// to this verifier -- nothing here decodes it, because the only thing that can check it is the
// relay's nonce challenge -- so a readable string says so more clearly than a real one would.
const testJKT = "jkt-of-the-machine-enrolment-key"

// machineClaims is validClaims turned into a well-formed machine token: the uplink audience,
// kind=machine, and #153's `cnf.jkt`.
func machineClaims() map[string]any {
	claims := validClaims()
	claims["kind"] = "machine"
	claims["sub"] = testMachSub
	claims["aud"] = testMachAud
	claims["cnf"] = map[string]any{"jkt": testJKT}
	return claims
}

// TestAcceptsMachineToken pins that machine tokens verify. The kind separation is enforced by
// the middleware, not by refusing to verify -- the uplink needs its credential checked.
func TestAcceptsMachineToken(t *testing.T) {
	key, jwks, _ := testKey(t)
	principal, err := newTestVerifier(t, nil).Verify(context.Background(),
		signToken(t, key, validHeader(jwks), machineClaims()))
	if err != nil {
		t.Fatalf("rejected a well-formed machine token: %v", err)
	}
	if principal.Kind != tokens.KindMachine || principal.ID != testMachSub {
		t.Errorf("principal %+v", principal)
	}
	// The thumbprint is surfaced, not merely tolerated: the relay compares it against the key a
	// peer signs a nonce with, so a verifier that checked `cnf` and dropped it would leave
	// nothing to compare against and the challenge would have to trust the peer's own key.
	if principal.KeyThumbprint != testJKT {
		t.Errorf("KeyThumbprint %q, want %q", principal.KeyThumbprint, testJKT)
	}
}

/*
#153's proof-of-possession binding, as a pair.

A machine token *must* carry `cnf.jkt` and a user token *must not*. Both halves are refusals and
both were watched to fail before checkConfirmation existed:

  - Without the machine half, a token minted before #153 -- or one an attacker stripped the claim
    from, were `cnf` merely optional -- is the replayable bearer credential the whole issue is
    about, and the relay would have no thumbprint to challenge against.
  - Without the user half, a `cnf` could be attached to a user token and read by an auditor as a
    binding, while nothing in the system ever challenges a user connection for a signature.
*/
func TestMachineTokenWithoutCnfIsRefused(t *testing.T) {
	key, jwks, _ := testKey(t)
	verifier := newTestVerifier(t, nil)

	for _, testCase := range []struct {
		name string
		cnf  any
		// present distinguishes "no cnf member at all" from "a cnf member holding this".
		present bool
	}{
		{name: "absent"},
		{name: "empty object", cnf: map[string]any{}, present: true},
		{name: "empty jkt", cnf: map[string]any{"jkt": ""}, present: true},
		{name: "jkt is a number", cnf: map[string]any{"jkt": 7}, present: true},
		{name: "jkt is null", cnf: map[string]any{"jkt": nil}, present: true},
		{name: "cnf is a string", cnf: testJKT, present: true},
		{name: "wrong-case JKT", cnf: map[string]any{"JKT": testJKT}, present: true},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			claims := machineClaims()
			if testCase.present {
				claims["cnf"] = testCase.cnf
			} else {
				delete(claims, "cnf")
			}
			_, err := verifier.Verify(context.Background(),
				signToken(t, key, validHeader(jwks), claims))
			if err == nil {
				t.Fatal("accepted a machine token with no usable cnf.jkt; it would replay from any host")
			}
			if !isRejection(err) {
				t.Errorf("a missing binding is a rejection, not an outage: %v", err)
			}
		})
	}
}

func TestUserTokenCarryingCnfIsRefused(t *testing.T) {
	key, jwks, _ := testKey(t)
	claims := validClaims()
	claims["cnf"] = map[string]any{"jkt": testJKT}
	if _, err := newTestVerifier(t, nil).Verify(context.Background(),
		signToken(t, key, validHeader(jwks), claims)); err == nil {
		t.Fatal("accepted a user token carrying a cnf nothing verifies")
	}
}

// --- the epoch floor -------------------------------------------------------------------

// staticFloor answers one number for every principal.
type staticFloor int64

func (f staticFloor) FloorFor(context.Context, tokens.Kind, string) (int64, error) {
	return int64(f), nil
}

func (f staticFloor) DeviceFloor(context.Context, string) (int64, error) {
	return int64(f), nil
}

type brokenFloor struct{}

func (brokenFloor) FloorFor(context.Context, tokens.Kind, string) (int64, error) {
	return 0, errors.New("authorization_epoch is unreachable")
}

func (brokenFloor) DeviceFloor(context.Context, string) (int64, error) {
	return 0, errors.New("authorization_epoch is unreachable")
}

// TestEpochFloor is §4.3's revocation rule, applied at the verifying end.
func TestEpochFloor(t *testing.T) {
	key, jwks, _ := testKey(t)

	cases := []struct {
		name   string
		rule   string
		floor  EpochFloor
		aze    any // nil omits the claim
		accept bool
	}{
		{"no-floor-no-aze", "epoch 0 is `never bumped`, and every token this service mints today has no aze",
			staticFloor(0), nil, true},
		{"no-floor-with-aze", "an aze passes freely when nothing has been revoked for the principal",
			staticFloor(0), 41, true},
		{"aze-above-floor", "a token minted after the revocation is still good", staticFloor(7), 8, true},
		{"aze-at-floor", "the floor is inclusive", staticFloor(7), 7, true},
		{"aze-below-floor", "the revocation bites: an epoch below the floor is refused",
			staticFloor(7), 6, false},
		{"aze-missing-below-floor", "once a floor exists, omitting the claim must not be a way around it",
			staticFloor(7), nil, false},
		{"aze-fractional", "a fractional epoch is not a generation number, so it counts as absent and fails the floor",
			staticFloor(7), 7.5, false},
		{"aze-unsafe-integer", "beyond 2^53 the claim is unreadable by the other language's verifier, so it counts as absent",
			staticFloor(7), int64(1) << 60, false},
		{"aze-string", "a quoted epoch is not a number", staticFloor(7), "9", false},
		{"aze-negative", "a negative epoch would compare below every floor", staticFloor(7), -1, false},
		{"aze-fractional-no-floor", "with no floor even a malformed aze is harmless: it is simply not surfaced",
			staticFloor(0), 7.5, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			claims := validClaims()
			if tc.aze != nil {
				claims["aze"] = tc.aze
			}
			verifier := newTestVerifier(t, tc.floor)
			_, err := verifier.Verify(context.Background(), signToken(t, key, validHeader(jwks), claims))
			if tc.accept && err != nil {
				t.Fatalf("rejected: %s (%v)", tc.rule, err)
			}
			if !tc.accept && err == nil {
				t.Fatalf("accepted: %s", tc.rule)
			}
		})
	}
}

// TestUnreadableFloorFailsClosedAndSaysSo pins the third failure class. The token is
// impeccable; the floor store is down. It must not verify -- a floor that cannot be read
// cannot prove the token was not revoked -- and it must be distinguishable from a bad token,
// because "every credential in the fleet is suddenly invalid" and "Postgres is down" send an
// operator to different places.
func TestUnreadableFloorFailsClosedAndSaysSo(t *testing.T) {
	key, jwks, _ := testKey(t)
	_, err := newTestVerifier(t, brokenFloor{}).Verify(context.Background(),
		signToken(t, key, validHeader(jwks), validClaims()))
	if err == nil {
		t.Fatal("verified a token whose principal's epoch floor could not be read")
	}
	if !errors.Is(err, ErrFloorUnavailable) {
		t.Errorf("error %v is not ErrFloorUnavailable, so a database outage is reported as a forged token", err)
	}
	if isRejection(err) {
		t.Error("an unreadable floor is classed as a rejection, which sends an operator hunting the wrong thing")
	}
}

// TestNilFloorMeansNoRevocations documents the zero value rather than leaving it to be
// discovered: a verifier configured with no floor source behaves as one with no revocations,
// which is the relay's NO_EPOCH_FLOOR and its behaviour before §4.3 existed.
func TestNilFloorMeansNoRevocations(t *testing.T) {
	key, jwks, _ := testKey(t)
	claims := validClaims()
	claims["aze"] = 3
	principal, err := newTestVerifier(t, nil).Verify(context.Background(),
		signToken(t, key, validHeader(jwks), claims))
	if err != nil {
		t.Fatalf("a nil floor must mean `nothing revoked`: %v", err)
	}
	if principal.Aze == nil || *principal.Aze != 3 {
		t.Errorf("principal %+v does not carry the token's aze", principal)
	}
}

// --- construction ----------------------------------------------------------------------

// TestNewVerifierRefusesUnusablePolicy keeps a misconfiguration at startup rather than in a
// handler. The equal-audiences case is the one that matters: it silently collapses the
// kind-keyed audience rule into "any audience", so every machine token would satisfy every
// user route. internal/config and tokens.NewIssuer refuse the same pair.
func TestNewVerifierRefusesUnusablePolicy(t *testing.T) {
	_, _, keys := testKey(t)
	base := VerifierConfig{
		Keys: keys, Issuer: testIssuer,
		UserAudience: testUserAud, MachineAudience: testMachAud,
	}
	cases := []struct {
		name   string
		mutate func(c *VerifierConfig)
	}{
		{"no-keys", func(c *VerifierConfig) { c.Keys = nil }},
		{"no-issuer", func(c *VerifierConfig) { c.Issuer = "" }},
		{"no-user-audience", func(c *VerifierConfig) { c.UserAudience = "" }},
		{"no-machine-audience", func(c *VerifierConfig) { c.MachineAudience = "" }},
		{"equal-audiences", func(c *VerifierConfig) { c.MachineAudience = c.UserAudience }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg := base
			tc.mutate(&cfg)
			if _, err := NewVerifier(cfg); err == nil {
				t.Fatal("built a verifier from an unusable policy")
			}
		})
	}
}

// TestNewKeySetRejectsUnusableKeys: a key set is the root of trust, so a document that does
// not describe an Ed25519 public key must fail loudly at startup rather than produce a
// verifier that rejects everything.
func TestNewKeySetRejectsUnusableKeys(t *testing.T) {
	valid := tokens.JWK{Crv: "Ed25519", Kty: "OKP", X: b64(make([]byte, ed25519.PublicKeySize)), Kid: "k1"}
	cases := []struct {
		name   string
		mutate func(k *tokens.JWK)
	}{
		{"wrong-kty", func(k *tokens.JWK) { k.Kty = "EC" }},
		{"wrong-crv", func(k *tokens.JWK) { k.Crv = "P-256" }},
		{"no-kid", func(k *tokens.JWK) { k.Kid = "" }},
		{"short-key", func(k *tokens.JWK) { k.X = b64(make([]byte, 16)) }},
		{"not-base64", func(k *tokens.JWK) { k.X = "!!!!" }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			key := valid
			tc.mutate(&key)
			if _, err := NewKeySet(tokens.JWKS{Keys: []tokens.JWK{key}}); err == nil {
				t.Fatal("accepted an unusable key")
			}
		})
	}
	if _, err := NewKeySet(tokens.JWKS{}); err == nil {
		t.Error("accepted an empty key set, which verifies nothing but says so only at request time")
	}
	duplicate := tokens.JWKS{Keys: []tokens.JWK{valid, valid}}
	if _, err := NewKeySet(duplicate); err == nil {
		t.Error("accepted two keys under one kid; the second would silently shadow the first")
	}
}

// TestSignerKeySetRoundTrip closes the loop with the real issuer: what this service publishes
// is what this service can verify. Without it, a change to the JWKS shape would be caught only
// by the relay.
func TestSignerKeySetRoundTrip(t *testing.T) {
	seed := sha256.Sum256([]byte("cadre-api verifier round trip seed v1"))
	signer, err := tokens.NewSignerFromSeed(seed[:])
	if err != nil {
		t.Fatalf("signer: %v", err)
	}
	issuer, err := tokens.NewIssuer(signer, tokens.IssuerConfig{
		Issuer: testIssuer, UserAudience: testUserAud, MachineAudience: testMachAud,
		AccessTokenTTL: time.Hour,
	})
	if err != nil {
		t.Fatalf("issuer: %v", err)
	}
	token, err := issuer.IssueAccessToken(tokens.Principal{Kind: tokens.KindUser, ID: "u-round-trip"})
	if err != nil {
		t.Fatalf("mint: %v", err)
	}
	keys, err := NewKeySet(signer.JWKS())
	if err != nil {
		t.Fatalf("key set: %v", err)
	}
	verifier, err := NewVerifier(VerifierConfig{
		Keys: keys, Issuer: testIssuer,
		UserAudience: testUserAud, MachineAudience: testMachAud,
	})
	if err != nil {
		t.Fatalf("verifier: %v", err)
	}
	principal, err := verifier.Verify(context.Background(), token)
	if err != nil {
		t.Fatalf("this service cannot verify its own freshly minted token: %v", err)
	}
	if principal.ID != "u-round-trip" || principal.Kind != tokens.KindUser {
		t.Errorf("principal %+v", principal)
	}
}

// --- helpers ----------------------------------------------------------------------------

// b64Padded re-encodes a segment with standard padding, which a JWS must not carry.
func b64Padded(segment string) string {
	raw, err := base64.RawURLEncoding.DecodeString(segment)
	if err != nil {
		return segment
	}
	return base64.URLEncoding.EncodeToString(raw)
}

// nonCanonical produces a different spelling of the same bytes by setting the unused trailing
// bits of the final base64 character. Go's decoder accepts it; a token is a credential and
// should have exactly one spelling.
func nonCanonical(t *testing.T, segment string) string {
	t.Helper()
	raw, err := base64.RawURLEncoding.DecodeString(segment)
	if err != nil {
		t.Fatalf("decode segment: %v", err)
	}
	if len(raw)%3 == 0 {
		// No slack bits to flip; pad the payload so there are. The caller only needs *a*
		// non-canonical encoding of *some* valid segment.
		raw = append(raw, ' ')
	}
	encoded := []byte(base64.RawURLEncoding.EncodeToString(raw))
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
	last := encoded[len(encoded)-1]
	index := strings.IndexByte(alphabet, last)
	if index < 0 {
		t.Fatalf("unexpected base64 character %q", last)
	}
	// Setting the low bit of the final sextet changes the encoding without changing the
	// decoded bytes, when those bits are slack.
	encoded[len(encoded)-1] = alphabet[index|1]
	if string(encoded) == base64.RawURLEncoding.EncodeToString(raw) {
		encoded[len(encoded)-1] = alphabet[index&^1]
	}
	return string(encoded)
}

func flipLastByte(t *testing.T, segment string) string {
	t.Helper()
	raw, err := base64.RawURLEncoding.DecodeString(segment)
	if err != nil {
		t.Fatalf("decode segment: %v", err)
	}
	raw[len(raw)-1] ^= 0x01
	return b64(raw)
}

// deviceFloors is an EpochFloor whose device floor differs from its user floor, so a test can tell
// which of the two a rule consulted.
type deviceFloors struct{ user, device int64 }

func (f deviceFloors) FloorFor(context.Context, tokens.Kind, string) (int64, error) {
	return f.user, nil
}

func (f deviceFloors) DeviceFloor(context.Context, string) (int64, error) {
	return f.device, nil
}

// TestDeviceBinding is #869 at the verifying end: a token naming a device is refused once that
// device's floor passes its `dze`, whatever the user's floor says, and a malformed binding is
// refused rather than read as no binding.
func TestDeviceBinding(t *testing.T) {
	key, jwks, _ := testKey(t)
	cases := []struct {
		name    string
		floor   deviceFloors
		machine bool
		did     any // nil omits
		dze     any // nil omits
		accept  bool
	}{
		{"no-binding", deviceFloors{0, 9}, false, nil, nil, true},
		{"bound-current", deviceFloors{0, 0}, false, "d-1", 0, true},
		{"bound-at-floor", deviceFloors{0, 2}, false, "d-1", 2, true},
		{"bound-below-floor", deviceFloors{0, 1}, false, "d-1", 0, false},
		{"did-without-dze", deviceFloors{0, 0}, false, "d-1", nil, false},
		{"dze-without-did", deviceFloors{0, 0}, false, nil, 0, false},
		{"did-empty", deviceFloors{0, 0}, false, "", 0, false},
		{"did-null", deviceFloors{0, 0}, false, json.RawMessage("null"), 0, false},
		{"did-number", deviceFloors{0, 0}, false, 7, 0, false},
		{"did-on-machine", deviceFloors{0, 0}, true, "d-1", 0, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			claims := validClaims()
			if tc.machine {
				claims = machineClaims()
			}
			if tc.did != nil {
				claims["did"] = tc.did
			}
			if tc.dze != nil {
				claims["dze"] = tc.dze
			}
			principal, err := newTestVerifier(t, tc.floor).Verify(context.Background(),
				signToken(t, key, validHeader(jwks), claims))
			if tc.accept && err != nil {
				t.Fatalf("rejected: %v", err)
			}
			if !tc.accept && err == nil {
				t.Fatalf("accepted %+v", principal)
			}
			if tc.accept && tc.did != nil && (principal.DeviceID != tc.did || principal.DeviceAze == nil) {
				t.Errorf("principal %+v does not carry the token's device binding", principal)
			}
		})
	}
}
