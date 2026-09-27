package auth

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"
)

/*
The independent half of the token contract (#159, item 2b.1).

The fixture used to be a contract because a second implementation held the other end of it: the
TypeScript relay verified every token with `jose` and asserted every verdict. That relay is gone
(#112), and with it the only party the Go signer could not edit into agreement. What is left is one
codebase that signs the tokens, writes the file with `-update`, and verifies what it wrote -- so a
signer that started minting differently-shaped tokens (an extra claim, a mis-derived `kid`, a `cnf`
naming the wrong key, an `aze` off by one) would regenerate the fixture, pass the freshness fence
and pass TestContractVerdicts, all at once.

This file plays the role the relay used to. It reads the **committed** file and holds it against
expectations written out here, with nothing from `internal/tokens` in the loop. The table is a
snapshot of the fixture taken at #159 and checked by hand against each case's stated rule, so it is
independent of any *later* signer change rather than a from-first-principles proof of today's:

  - the keys are re-derived from the seed *sentences* with `crypto/ed25519` directly;
  - `kid` and `cnf.jkt` are recomputed as RFC 7638 thumbprints from the raw public key;
  - every token's header and claim set is compared **exactly** -- no extra, missing or repeated
    members, canonical unpadded base64url -- against the literal JSON below, and its verdict
    against the literal verdict;
  - the document's own members, and each token entry's, are pinned as key sets;
  - every signature is checked with `ed25519.Verify` against the independently derived key.

So a change on either side fails here: change the signer and the committed file no longer matches
this table; hand-edit the file and the freshness fence in `internal/tokens` fails. Updating this
table is a deliberate, reviewable act -- which is the property "a file it cannot edit into
agreement" used to provide.
*/

// The seed sentences, copied from internal/tokens/contract_test.go on purpose. They are the one
// input this file shares with the generator, and they are inputs, not outputs: every value derived
// from them below is derived here.
const (
	independentFixtureSeed = "cadre-api relay contract fixture seed v1"
	independentForeignSeed = "cadre-api relay contract intruder seed v1"
	independentMachineSeed = "cadre-api relay contract machine key seed v1"
)

// expectedToken is one row of the contract. `$KID` and `$JKT` stand for the
// fixture key's `kid` and the machine key's thumbprint, both computed in this file.
type expectedToken struct {
	verdict string
	header  string
	claims  string
	// signedBy is which independently derived key must verify the signature: "fixture", "foreign",
	// or "" for the unsecured token whose signature segment is empty.
	signedBy string
}

const (
	contractUserClaims    = `{"aud":"cadre-relay","exp":4102444800,"iat":1767225600,"iss":"cadre-api","kind":"user","sub":"u-fixture-1"}`
	contractMachineClaims = `{"aud":"cadre-relay-uplink","cnf":{"jkt":"$JKT"},"exp":4102444800,"iat":1767225600,"iss":"cadre-api","kind":"machine","sub":"m-fixture-1"}`
	contractEdHeader      = `{"alg":"EdDSA","kid":"$KID","typ":"JWT"}`
)

var expectedContract = map[string]expectedToken{
	// --- accepted ---
	"user-valid":             {"accept", contractEdHeader, contractUserClaims, "fixture"},
	"machine-valid":          {"accept", contractEdHeader, contractMachineClaims, "fixture"},
	"user-with-aze-no-floor": {"accept", contractEdHeader, `{"aud":"cadre-relay","aze":41,"exp":4102444800,"iat":1767225600,"iss":"cadre-api","kind":"user","sub":"u-fixture-1"}`, "fixture"},
	"aze-at-floor":           {"accept", contractEdHeader, `{"aud":"cadre-relay","aze":7,"exp":4102444800,"iat":1767225600,"iss":"cadre-api","kind":"user","sub":"u-fixture-revoked"}`, "fixture"},

	// --- rejected ---
	"wrong-iss":                        {"reject", contractEdHeader, `{"aud":"cadre-relay","exp":4102444800,"iat":1767225600,"iss":"cadre-api-staging","kind":"user","sub":"u-fixture-1"}`, "fixture"},
	"wrong-aud":                        {"reject", contractEdHeader, `{"aud":"cadre-web","exp":4102444800,"iat":1767225600,"iss":"cadre-api","kind":"user","sub":"u-fixture-1"}`, "fixture"},
	"both-audiences":                   {"reject", contractEdHeader, `{"aud":["cadre-relay","cadre-relay-uplink"],"exp":4102444800,"iat":1767225600,"iss":"cadre-api","kind":"user","sub":"u-fixture-1"}`, "fixture"},
	"machine-token-with-user-audience": {"reject", contractEdHeader, `{"aud":"cadre-relay","cnf":{"jkt":"$JKT"},"exp":4102444800,"iat":1767225600,"iss":"cadre-api","kind":"machine","sub":"m-fixture-1"}`, "fixture"},
	"machine-without-cnf":              {"reject", contractEdHeader, `{"aud":"cadre-relay-uplink","exp":4102444800,"iat":1767225600,"iss":"cadre-api","kind":"machine","sub":"m-fixture-1"}`, "fixture"},
	"machine-with-empty-cnf-jkt":       {"reject", contractEdHeader, `{"aud":"cadre-relay-uplink","cnf":{"jkt":""},"exp":4102444800,"iat":1767225600,"iss":"cadre-api","kind":"machine","sub":"m-fixture-1"}`, "fixture"},
	"user-with-cnf":                    {"reject", contractEdHeader, `{"aud":"cadre-relay","cnf":{"jkt":"$JKT"},"exp":4102444800,"iat":1767225600,"iss":"cadre-api","kind":"user","sub":"u-fixture-1"}`, "fixture"},
	"user-token-with-uplink-audience":  {"reject", contractEdHeader, `{"aud":"cadre-relay-uplink","exp":4102444800,"iat":1767225600,"iss":"cadre-api","kind":"user","sub":"u-fixture-1"}`, "fixture"},
	"unknown-kind":                     {"reject", contractEdHeader, `{"aud":"cadre-relay","exp":4102444800,"iat":1767225600,"iss":"cadre-api","kind":"admin","sub":"u-fixture-1"}`, "fixture"},
	"kind-wrong-case":                  {"reject", contractEdHeader, `{"aud":"cadre-relay","exp":4102444800,"iat":1767225600,"iss":"cadre-api","kind":"User","sub":"u-fixture-1"}`, "fixture"},
	"missing-kid":                      {"reject", `{"alg":"EdDSA","typ":"JWT"}`, contractUserClaims, "fixture"},
	"unknown-kid":                      {"reject", `{"alg":"EdDSA","kid":"k-not-published","typ":"JWT"}`, contractUserClaims, "fixture"},
	"expired":                          {"reject", contractEdHeader, `{"aud":"cadre-relay","exp":1767225660,"iat":1767225600,"iss":"cadre-api","kind":"user","sub":"u-fixture-1"}`, "fixture"},
	"alg-hs256-eddsa-key":              {"reject", `{"alg":"HS256","kid":"$KID","typ":"JWT"}`, contractUserClaims, "fixture"},
	"alg-none":                         {"reject", `{"alg":"none","kid":"$KID","typ":"JWT"}`, contractUserClaims, "fixture"},
	"alg-none-unsigned":                {"reject", `{"alg":"none","kid":"$KID","typ":"JWT"}`, contractUserClaims, ""},
	"foreign-signature":                {"reject", contractEdHeader, contractUserClaims, "foreign"},
	"aze-below-floor":                  {"reject", contractEdHeader, `{"aud":"cadre-relay","aze":6,"exp":4102444800,"iat":1767225600,"iss":"cadre-api","kind":"user","sub":"u-fixture-revoked"}`, "fixture"},
	"aze-missing-below-floor":          {"reject", contractEdHeader, `{"aud":"cadre-relay","exp":4102444800,"iat":1767225600,"iss":"cadre-api","kind":"user","sub":"u-fixture-revoked"}`, "fixture"},
}

// independentKey derives an Ed25519 public key from a seed sentence with the standard library
// alone: seed = SHA-256(sentence), key = RFC 8032 key generation from that seed.
func independentKey(sentence string) ed25519.PublicKey {
	seed := sha256.Sum256([]byte(sentence))
	return ed25519.NewKeyFromSeed(seed[:]).Public().(ed25519.PublicKey)
}

// rfc7638 is the Ed25519 JWK thumbprint, written out from the RFC rather than called: the
// required members in lexicographic order, no whitespace, SHA-256, base64url.
func rfc7638(public ed25519.PublicKey) string {
	canonical := `{"crv":"Ed25519","kty":"OKP","x":"` + base64.RawURLEncoding.EncodeToString(public) + `"}`
	sum := sha256.Sum256([]byte(canonical))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// strictJSON parses a JSON document into generic values with numbers kept as written, so two
// documents compare equal only if they carry the same members with the same values -- an extra
// claim, a missing one, or `1` for `"1"` all differ. A repeated member is refused outright rather
// than collapsed to its last value, and so is anything after the document.
func strictJSON(t *testing.T, what string, raw []byte) any {
	t.Helper()
	value, err := parseStrict(raw)
	if err != nil {
		t.Fatalf("%s: %v (%s)", what, err, raw)
	}
	return value
}

func parseStrict(raw []byte) (any, error) {
	if err := refuseDuplicateMembers(json.NewDecoder(bytes.NewReader(raw))); err != nil {
		return nil, err
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return nil, err
	}
	// A second Decode, not `More()`: `More` reports false before a stray `}` or `]`, so
	// `{"a":1}}` would pass it.
	var extra any
	if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
		return nil, errors.New("trailing data after the document")
	}
	return value, nil
}

// refuseDuplicateMembers walks one JSON value token by token and fails on an object that names
// a member twice -- `{"kid":"a","kid":"b"}` decodes into a map as its last value alone.
func refuseDuplicateMembers(decoder *json.Decoder) error {
	token, err := decoder.Token()
	if err != nil {
		return err
	}
	delim, ok := token.(json.Delim)
	if !ok {
		return nil
	}
	switch delim {
	case '{':
		seen := map[string]bool{}
		for decoder.More() {
			key, err := decoder.Token()
			if err != nil {
				return err
			}
			name, _ := key.(string)
			if seen[name] {
				return errors.New("member " + name + " appears twice")
			}
			seen[name] = true
			if err := refuseDuplicateMembers(decoder); err != nil {
				return err
			}
		}
	case '[':
		for decoder.More() {
			if err := refuseDuplicateMembers(decoder); err != nil {
				return err
			}
		}
	}
	_, err = decoder.Token() // the closing delimiter
	return err
}

// contractSegment decodes one JWS segment and requires it to be the canonical encoding of what
// it decodes to. The verifier refuses a non-canonical segment (verify.go), so a signer that began
// emitting one would turn every rejection case into a base64 rejection -- still "reject", no
// longer testing its rule -- and a lenient decode here would not notice.
func contractSegment(t *testing.T, what, segment string) []byte {
	t.Helper()
	raw, err := canonicalSegment(segment)
	if err != nil {
		t.Fatalf("%s: %v", what, err)
	}
	return raw
}

func canonicalSegment(segment string) ([]byte, error) {
	raw, err := base64.RawURLEncoding.DecodeString(segment)
	if err != nil {
		return nil, err
	}
	if base64.RawURLEncoding.EncodeToString(raw) != segment {
		return nil, errors.New("not the canonical base64url of its bytes: " + segment)
	}
	return raw, nil
}

// keySet is an object's member names, for pinning the shape of the fixture document itself.
func keySet(t *testing.T, what string, value any) []string {
	t.Helper()
	object, ok := value.(map[string]any)
	if !ok {
		t.Fatalf("%s is not an object", what)
	}
	keys := make([]string, 0, len(object))
	for key := range object {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}

// TestContractClaimsAreIndependentlyExpected is the assertion 2b.1 asked for.
func TestContractClaimsAreIndependentlyExpected(t *testing.T) {
	raw, err := os.ReadFile(filepath.Clean(fixtureRelPath))
	if err != nil {
		t.Fatalf("read the contract fixture: %v", err)
	}
	// The document's shape first, generically: the struct decode below matches names
	// case-insensitively and drops members it does not know, so on its own it would let a renamed
	// or added member through.
	whole := strictJSON(t, "the fixture", raw)
	if got, want := keySet(t, "the fixture", whole), []string{"audiences", "epochFloors", "generator", "issuer", "jwks", "note", "tokens"}; !reflect.DeepEqual(got, want) {
		t.Errorf("fixture members %v, want %v", got, want)
	}
	entries, _ := whole.(map[string]any)["tokens"].([]any)
	for index, entry := range entries {
		got := keySet(t, "a token entry", entry)
		name, _ := entry.(map[string]any)["name"].(string)
		want := []string{"name", "token", "verdict", "why"}
		if expected, ok := expectedContract[name]; ok && expected.verdict == "accept" {
			want = []string{"name", "principal", "token", "verdict", "why"}
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("token entry %d (%q) has members %v, want %v", index, name, got, want)
		}
	}
	var document struct {
		Issuer    string          `json:"issuer"`
		Audiences json.RawMessage `json:"audiences"`
		Floors    json.RawMessage `json:"epochFloors"`
		JWKS      json.RawMessage `json:"jwks"`
		Tokens    []struct {
			Name      string          `json:"name"`
			Verdict   string          `json:"verdict"`
			Principal json.RawMessage `json:"principal"`
			Token     string          `json:"token"`
		} `json:"tokens"`
	}
	if err := json.Unmarshal(raw, &document); err != nil {
		t.Fatalf("parse the contract fixture: %v", err)
	}

	fixtureKey := independentKey(independentFixtureSeed)
	foreignKey := independentKey(independentForeignSeed)
	kid := rfc7638(fixtureKey)
	jkt := rfc7638(independentKey(independentMachineSeed))
	expand := strings.NewReplacer("$KID", kid, "$JKT", jkt)

	// The configuration the verifier is built from, pinned for the same reason as the tokens: a
	// signer and a fixture that drifted together would otherwise take the verifier's settings with
	// them.
	if document.Issuer != "cadre-api" {
		t.Errorf("issuer %q, want cadre-api", document.Issuer)
	}
	for _, pinned := range []struct {
		what string
		got  json.RawMessage
		want string
	}{
		{"audiences", document.Audiences, `{"user":"cadre-relay","machine":"cadre-relay-uplink"}`},
		{"epochFloors", document.Floors, `{"user:u-fixture-revoked":7}`},
		{"jwks", document.JWKS, `{"keys":[{"crv":"Ed25519","kty":"OKP","x":"` +
			base64.RawURLEncoding.EncodeToString(fixtureKey) + `","alg":"EdDSA","kid":"` + kid + `","use":"sig"}]}`},
	} {
		if !reflect.DeepEqual(strictJSON(t, pinned.what, pinned.got), strictJSON(t, "expected "+pinned.what, []byte(pinned.want))) {
			t.Errorf("%s is %s, want %s", pinned.what, pinned.got, pinned.want)
		}
	}

	// The corpus is exactly this table: a case added to the generator has to be added here too,
	// and a case dropped from it is a failure rather than a smaller contract.
	seen := map[string]bool{}
	for _, token := range document.Tokens {
		seen[token.Name] = true
	}
	var missing, unexpected []string
	for name := range expectedContract {
		if !seen[name] {
			missing = append(missing, name)
		}
	}
	for name := range seen {
		if _, ok := expectedContract[name]; !ok {
			unexpected = append(unexpected, name)
		}
	}
	sort.Strings(missing)
	sort.Strings(unexpected)
	if len(missing) > 0 || len(unexpected) > 0 || len(document.Tokens) != len(expectedContract) {
		t.Fatalf("the fixture's cases differ from the independent table: missing %v, unexpected %v, "+
			"%d tokens for %d rows", missing, unexpected, len(document.Tokens), len(expectedContract))
	}

	for _, token := range document.Tokens {
		want := expectedContract[token.Name]
		t.Run(token.Name, func(t *testing.T) {
			if token.Verdict != want.verdict {
				t.Errorf("verdict %q, want %q", token.Verdict, want.verdict)
			}
			parts := strings.Split(token.Token, ".")
			if len(parts) != 3 {
				t.Fatalf("%d segments, want 3", len(parts))
			}
			header := contractSegment(t, "header", parts[0])
			claims := contractSegment(t, "claims", parts[1])
			if got, exp := strictJSON(t, "header", header), strictJSON(t, "expected header", []byte(expand.Replace(want.header))); !reflect.DeepEqual(got, exp) {
				t.Errorf("header %s, want %s", header, expand.Replace(want.header))
			}
			if got, exp := strictJSON(t, "claims", claims), strictJSON(t, "expected claims", []byte(expand.Replace(want.claims))); !reflect.DeepEqual(got, exp) {
				t.Errorf("claims %s, want %s", claims, expand.Replace(want.claims))
			}

			signingInput := []byte(parts[0] + "." + parts[1])
			switch want.signedBy {
			case "":
				if parts[2] != "" {
					t.Errorf("an unsecured token must have an empty signature segment, got %q", parts[2])
				}
			case "fixture", "foreign":
				signature := contractSegment(t, "signature", parts[2])
				signer, other := fixtureKey, foreignKey
				if want.signedBy == "foreign" {
					signer, other = foreignKey, fixtureKey
				}
				if !ed25519.Verify(signer, signingInput, signature) {
					t.Errorf("the signature does not verify under the independently derived %s key", want.signedBy)
				}
				// The foreign case is only a foreign case if the *published* key refuses it.
				if want.signedBy == "foreign" && ed25519.Verify(other, signingInput, signature) {
					t.Error("the foreign-signature token verifies under the published key")
				}
			default:
				t.Fatalf("unknown signer %q in the table", want.signedBy)
			}

			// An accepted token's promised principal must be the one its claims name, so the label
			// cannot drift from the token either.
			if want.verdict == "accept" {
				var claimSet struct {
					Sub  string `json:"sub"`
					Kind string `json:"kind"`
					Aze  *int64 `json:"aze"`
				}
				if err := json.Unmarshal(claims, &claimSet); err != nil {
					t.Fatalf("claims: %v", err)
				}
				principal := map[string]any{"kind": claimSet.Kind, "id": claimSet.Sub}
				if claimSet.Aze != nil {
					principal["aze"] = *claimSet.Aze
				}
				wantPrincipal, _ := json.Marshal(principal)
				if !reflect.DeepEqual(strictJSON(t, "principal", token.Principal), strictJSON(t, "expected principal", wantPrincipal)) {
					t.Errorf("principal %s, want %s", token.Principal, wantPrincipal)
				}
			} else if len(token.Principal) > 0 && string(token.Principal) != "null" {
				t.Errorf("a rejected token names a principal: %s", token.Principal)
			}
		})
	}
}

// TestContractClaimsHelpersAreStrict pins the strictness the table relies on: each of these
// would otherwise compare equal to a clean expectation and let a drifted token through.
func TestContractClaimsHelpersAreStrict(t *testing.T) {
	for _, bad := range []string{
		`{"kid":"a","kid":"b"}`,         // a repeated member, which a map keeps only the last of
		`{"cnf":{"jkt":"a","jkt":"b"}}`, // the same, nested
		`{"a":1}}`,                      // stray closing brace: `More()` misses it
		`{"a":1}]`,
		`{"a":1} 2`,
	} {
		if _, err := parseStrict([]byte(bad)); err == nil {
			t.Errorf("parseStrict accepted %s", bad)
		}
	}
	if _, err := parseStrict([]byte(`{"aud":["x","x"],"cnf":{"jkt":"a"}}`)); err != nil {
		t.Errorf("a repeated array element is not a repeated member: %v", err)
	}
	// "eyB" has non-zero trailing bits and the others carry whitespace: the stdlib decoder
	// tolerates both, and the verifier refuses both.
	for _, bad := range []string{"eyB", "ey J9", "eyJ9\n"} {
		if _, err := canonicalSegment(bad); err == nil {
			t.Errorf("canonicalSegment accepted %q", bad)
		}
	}
	if _, err := canonicalSegment(base64.RawURLEncoding.EncodeToString([]byte(`{"a":1}`))); err != nil {
		t.Errorf("a canonical segment was refused: %v", err)
	}
}
