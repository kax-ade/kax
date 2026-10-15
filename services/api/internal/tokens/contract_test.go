package tokens

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

/*
The cross-language token contract (go-services-migration architecture §4.1).

This file is the point of spec 2b. Everything else in the package could compile, run, and
serve a plausible-looking JWKS while minting tokens a verifier rejects. So the issuer and the
verifier meet in a committed artifact:

	this file writes  services/api/testdata/relay-contract.json
	                  - the JWKS, plus a labelled corpus of signed tokens
	internal/auth     contract_test.go asserts every verdict against the Go verifier, and
	                  contract_claims_test.go holds every token against expectations written
	                  and derived independently of this package (#159)

and each side has a test that fails if it drifts from the file.

**Historical note, because the rest of this comment still reads in its terms.** The verifier
this was written for was the TypeScript relay (`jose`, in `packages/relay`), a second
implementation in a second language. That relay was deleted (#112). What it contributed -- a
party the signer could not regenerate into agreement -- is now contract_claims_test.go's job; see
its header. The "relay-side" measurements recorded below were made against that relay and are
kept as the record of how each case was classified.

# No private key is committed

Ed25519 private keys are seed-derived (RFC 8032), so a 32-byte seed reproduces the whole
keypair in either language. The seeds below are SHA-256 of a fixed string in this file -
32 fixed bytes, written down as the sentence that generates them rather than as a base64
blob a scanner would flag and a reader could mistake for a real key. The committed fixture
therefore holds public keys and signatures only.

# The rejection cases are the substance

A fixture where every token is expected to verify proves that one happy path works. What
2a's verifier is *for* is refusing the other sixteen, so each rejection is labelled with
the rule it violates, and each has a valid counterpart differing in that one respect - a
verifier that rejected everything would fail the accept cases and be caught.

# Not every rejection has the same teeth, and saying which is part of the contract

Measured against the relay's actual verifier, not assumed. Two classes:

**Rule-strength** - deleting one named check in `auth.ts` makes the token verify, so the case
kills a single-site mutation: `wrong-iss` (the `issuer` pin), `both-audiences`,
`machine-token-with-user-audience`, `user-token-with-uplink-audience` (the kind-keyed audience
rule), `unknown-kind`, `kind-wrong-case` (the `kind` guard), `missing-kid` (the `kid` guard -
a one-key set resolves an unlabelled token happily), `aze-below-floor` and
`aze-missing-below-floor` (the epoch floor).

**Interop-strength** - the token is refused by the JWS layer itself, so no relay-side rule
can be mutated into accepting it. These pin that Go emits what the other language reads, which
is this fixture's other job, but they are not mutation tests: `wrong-aud` (redundant with the
kind-keyed rule - `auth.ts` says so explicitly and explains why both checks stay),
`unknown-kid` and `foreign-signature` (key resolution and signature checking are jose's, not
the relay's), `expired` (jose always enforces `exp`; the real assertion is that Go's numeric
`exp` is read as seconds), and all three `alg-*` cases.

The `alg-*` cases deserve the specific note, because their first labels overclaimed and a
review caught it. Verified by running the mutation: with the relay's `alg` dispatch broken so
that an HS256-labelled token reaches the JWKS path, jose still refuses it - first for the
pinned `algorithms`, and with that removed too, for `Unsupported "alg" value for a JSON Web Key
Set`, since an OKP key cannot do HS256. So these tokens cannot be accepted by any mutation of
the relay and prove only that a mislabelled `alg` is refused end to end.

The other direction of algorithm confusion - an `EdDSA` label over a valid HMAC signature,
which is the token a leaked symmetric secret buys - is **not expressible here at all**: it
requires the relay's own secret, which a Go generator does not and must not have. That
direction is covered in `auth-verify.test.ts`, and this fixture does not replace it.

# Verdicts hold on both sides of the HS256 transition window

Every verdict here is independent of `acceptHs256`, so the relay-side test asserts the
whole corpus twice (symmetric path live, and retired). `alg-hs256-eddsa-key` is the case
that distinguishes them: with the symmetric path live it is rejected because the HMAC does
not match, with it retired because no HS256 verifier exists at all. Both are "reject", and
asserting it under both settings is what pins the reason.
*/

// updateFixture regenerates the committed fixture instead of comparing against it:
//
//	go test ./internal/tokens -run TestRelayContractFixtureIsCurrent -update
//
// The golden-file pattern rather than a build step, because the freshness assertion and the
// generator have to be the same code. A separate `go run ./cmd/gen-fixture` can be forgotten
// in a way that a failing test cannot.
var updateFixture = flag.Bool("update", false, "rewrite testdata/relay-contract.json from the current signer")

// fixtureRelPath is two levels up from this package, not the usual per-package `testdata/`.
// Deliberate: the relay's test reads the same file, so it has one stable, greppable path at
// the root of the module rather than one buried in an internal package's directory.
const fixtureRelPath = "../../testdata/relay-contract.json"

// fixtureSeed derives the keypair the fixture publishes and signs with.
var fixtureSeed = sha256.Sum256([]byte("cadre-api relay contract fixture seed v1"))

// foreignSeed derives a key that is *not* in the published JWKS, for the
// right-kid-wrong-signature case. Without it, "the JWKS is actually consulted" is untested:
// a verifier that skipped signature checking entirely would pass every other case here.
var foreignSeed = sha256.Sum256([]byte("cadre-api relay contract intruder seed v1"))

// machineSeed derives the *machine's* enrolment key -- the key `cnf.jkt` binds a machine token
// to (issue #153). A third keypair rather than a reuse of either above, because it plays a
// different role: this one never signs a token, it is the key a daemon proves possession of.
var machineSeed = sha256.Sum256([]byte("cadre-api relay contract machine key seed v1"))

// fixtureMachineKey is that key in the spelling `public."Machine"."publicKey"` stores, and
// fixtureMachineJKT is its thumbprint. Computed rather than written down, so the fixture cannot
// carry a thumbprint that names a key it does not also carry.
func fixtureMachineKey(t *testing.T) (publicKey, jkt string) {
	t.Helper()
	signer, err := NewSignerFromSeed(machineSeed[:])
	if err != nil {
		t.Fatalf("signer from machine seed: %v", err)
	}
	raw, err := base64.RawURLEncoding.DecodeString(signer.JWKS().Keys[0].X)
	if err != nil {
		t.Fatalf("decode the machine public key: %v", err)
	}
	publicKey = MachineKeyEncoding.EncodeToString(raw)
	jkt, err = KeyThumbprint(publicKey)
	if err != nil {
		t.Fatalf("thumbprint the machine public key: %v", err)
	}
	return publicKey, jkt
}

// Fixed instants, so the file is byte-stable. 2026-01-01T00:00:00Z and 2100-01-01T00:00:00Z.
//
// A far-future `exp` rather than a relative one because the committed artifact has to keep
// verifying: a fixture whose tokens expire is a test suite that turns red on a date nobody
// wrote down. The expired case is the one place that is not what we want, so it gets its own
// timestamp rather than being produced by waiting.
const (
	fixtureIssuedAt   int64 = 1767225600
	fixtureExpiresAt  int64 = 4102444800
	fixtureExpiredAt  int64 = 1767225660
	fixtureIssuer           = "cadre-api"
	fixtureUserAud          = "cadre-relay"
	fixtureMachineAud       = "cadre-relay-uplink"
	// The subject a floor is configured for. Every `aze` case uses it, and every other
	// token uses a subject with no floor - which is what makes "no aze, no floor: fine" and
	// "no aze, floor exists: rejected" both testable in one corpus.
	fixtureRevokedSub       = "u-fixture-revoked"
	fixtureEpochFloor int64 = 7
)

// contractFixture is the committed document. JSON field order is this struct's field order,
// which is also the order a human reads it in.
type contractFixture struct {
	Note string `json:"note"`
	// Generator names the code that owns this file, so someone editing it by hand finds the
	// test that will overwrite their edit.
	Generator string `json:"generator"`
	Issuer    string `json:"issuer"`
	Audiences struct {
		User    string `json:"user"`
		Machine string `json:"machine"`
	} `json:"audiences"`
	// EpochFloors is what the verifier must be configured with, keyed `kind:id` exactly as
	// the relay's EpochFloor is keyed - by kind *and* id, because user and machine ids come
	// from the same space in different tables.
	EpochFloors map[string]int64 `json:"epochFloors"`
	// JWKS is the document /.well-known/jwks.json serves, verbatim.
	JWKS   JWKS            `json:"jwks"`
	Tokens []contractToken `json:"tokens"`
}

type contractToken struct {
	Name string `json:"name"`
	// Verdict is "accept" or "reject" - the assertion the other language makes.
	Verdict string `json:"verdict"`
	// Why is the rule this token exercises, in words, so a failure report names a rule
	// rather than an index.
	Why string `json:"why"`
	// Principal is the exact object `checkToken` must return, present only on accepts.
	Principal *contractPrincipal `json:"principal,omitempty"`
	Token     string             `json:"token"`
}

type contractPrincipal struct {
	Kind string `json:"kind"`
	ID   string `json:"id"`
	Aze  *int64 `json:"aze,omitempty"`
}

const (
	verdictAccept = "accept"
	verdictReject = "reject"
)

func aze(value int64) *int64 { return &value }

// buildFixture is the generator. Kept separate from the assertion so the freshness test and
// the `-update` write are provably the same bytes.
func buildFixture(t *testing.T) contractFixture {
	t.Helper()
	signer, err := NewSignerFromSeed(fixtureSeed[:])
	if err != nil {
		t.Fatalf("signer from fixture seed: %v", err)
	}
	foreign, err := NewSignerFromSeed(foreignSeed[:])
	if err != nil {
		t.Fatalf("signer from foreign seed: %v", err)
	}
	kid := signer.Kid()

	// base is a well-formed user token; every case below states only its own deviation, so
	// the diff between an accept and a reject is visible in one line.
	base := Claims{
		Iss:  fixtureIssuer,
		Sub:  "u-fixture-1",
		Aud:  fixtureUserAud,
		Kind: string(KindUser),
		Iat:  fixtureIssuedAt,
		Exp:  fixtureExpiresAt,
	}
	edHeader := header{Alg: "EdDSA", Typ: "JWT", Kid: kid}

	// with returns a copy of base with a mutation applied - the Go equivalent of the
	// relay test's `edToken(key, {...})` overrides.
	with := func(mutate func(c *Claims)) Claims {
		claims := base
		mutate(&claims)
		return claims
	}

	// machineBase is the machine counterpart of base: the uplink audience, kind=machine, and
	// `cnf.jkt` naming the enrolment key. Every machine case below deviates from *this*, so a
	// machine rejection isolates one rule rather than also failing the cnf requirement.
	_, machineJKT := fixtureMachineKey(t)
	machineBase := with(func(c *Claims) {
		c.Sub = "m-fixture-1"
		c.Kind = string(KindMachine)
		c.Aud = fixtureMachineAud
		c.Cnf = &Confirmation{JKT: machineJKT}
	})
	withMachine := func(mutate func(c *Claims)) Claims {
		claims := machineBase
		mutate(&claims)
		return claims
	}

	type spec struct {
		name      string
		verdict   string
		why       string
		principal *contractPrincipal
		header    header
		claims    Claims
		// signWith defaults to the published key; set only for the foreign-key case.
		signWith *Signer
		// unsigned emits `header.payload.` with an empty signature segment - the shape of an
		// RFC 7515 unsecured JWS. Not something signRaw can produce, and deliberately not
		// something production code should be able to.
		unsigned bool
	}

	specs := []spec{
		// --- accepted -----------------------------------------------------------------
		{
			name:      "user-valid",
			verdict:   verdictAccept,
			why:       "a user token as cadre-api mints it: pinned iss, the user audience, kind=user, a known kid",
			principal: &contractPrincipal{Kind: "user", ID: "u-fixture-1"},
			header:    edHeader,
			claims:    base,
		},
		{
			name:      "machine-valid",
			verdict:   verdictAccept,
			why:       "a machine token carries the uplink audience instead, so product routes reject it by default (§4.1), and cnf.jkt binding it to the machine's enrolment key (#153)",
			principal: &contractPrincipal{Kind: "machine", ID: "m-fixture-1"},
			header:    edHeader,
			claims:    machineBase,
		},
		{
			name:      "user-with-aze-no-floor",
			verdict:   verdictAccept,
			why:       "an aze is surfaced on the principal, and passes when no floor is known for that subject",
			principal: &contractPrincipal{Kind: "user", ID: "u-fixture-1", Aze: aze(41)},
			header:    edHeader,
			claims:    with(func(c *Claims) { c.Aze = aze(41) }),
		},
		{
			name:      "aze-at-floor",
			verdict:   verdictAccept,
			why:       "the floor is inclusive: an aze equal to it is still authorized (§4.3)",
			principal: &contractPrincipal{Kind: "user", ID: fixtureRevokedSub, Aze: aze(fixtureEpochFloor)},
			header:    edHeader,
			claims: with(func(c *Claims) {
				c.Sub = fixtureRevokedSub
				c.Aze = aze(fixtureEpochFloor)
			}),
		},

		// --- rejected -----------------------------------------------------------------
		{
			name:    "wrong-iss",
			verdict: verdictReject,
			why:     "iss is pinned; a token from another issuer that borrowed the same key set must not verify",
			header:  edHeader,
			claims:  with(func(c *Claims) { c.Iss = "cadre-api-staging" }),
		},
		{
			name:    "wrong-aud",
			verdict: verdictReject,
			why:     "aud is pinned to the relay's two audiences; a token minted for another service is not one of them",
			header:  edHeader,
			claims:  with(func(c *Claims) { c.Aud = "cadre-web" }),
		},
		{
			name:    "both-audiences",
			verdict: verdictReject,
			why:     "aud may be a list, but carrying both audiences would satisfy every 'is this audience mine' check at once - the user/machine separation undone in one claim",
			header:  edHeader,
			claims:  with(func(c *Claims) { c.Aud = []string{fixtureUserAud, fixtureMachineAud} }),
		},
		{
			name:    "machine-token-with-user-audience",
			verdict: verdictReject,
			why:     "the audience is kind-keyed: a machine credential bearing the user audience is a machine that can call user routes",
			header:  edHeader,
			claims:  withMachine(func(c *Claims) { c.Aud = fixtureUserAud }),
		},
		{
			name:    "machine-without-cnf",
			verdict: verdictReject,
			why:     "a machine token with no cnf is the pre-#153 bearer credential: replayable from any host for the whole TTL. Refused outright rather than accepted for a transition - see internal/relay/pop.go for the decision and its cost",
			header:  edHeader,
			claims:  withMachine(func(c *Claims) { c.Cnf = nil }),
		},
		{
			name:    "machine-with-empty-cnf-jkt",
			verdict: verdictReject,
			why:     "a present-but-empty jkt is not a binding; it would name every key and no key, and a verifier comparing a thumbprint against \"\" would admit any proof",
			header:  edHeader,
			claims:  withMachine(func(c *Claims) { c.Cnf = &Confirmation{JKT: ""} }),
		},
		{
			name:    "user-with-cnf",
			verdict: verdictReject,
			why:     "the cnf rule is a pair, like the audience rule: nothing challenges a user connection for a signature, so a cnf on a user token would read as a binding that is not enforced anywhere",
			header:  edHeader,
			claims:  with(func(c *Claims) { c.Cnf = &Confirmation{JKT: machineJKT} }),
		},
		{
			name:    "user-token-with-uplink-audience",
			verdict: verdictReject,
			why:     "the same rule from the other side: a user token must not carry the machine audience",
			header:  edHeader,
			claims:  with(func(c *Claims) { c.Aud = fixtureMachineAud }),
		},
		{
			name:    "unknown-kind",
			verdict: verdictReject,
			why:     `kind must be exactly "user" or "machine"; anything else is a principal type no authorization rule was written for`,
			header:  edHeader,
			claims:  with(func(c *Claims) { c.Kind = "admin" }),
		},
		{
			name:    "kind-wrong-case",
			verdict: verdictReject,
			why:     "the kind guard is exact, not case-insensitive: \"User\" is not a kind",
			header:  edHeader,
			claims:  with(func(c *Claims) { c.Kind = "User" }),
		},
		{
			name:    "missing-kid",
			verdict: verdictReject,
			why:     "kid is required even though the key set holds one key: an unlabelled token pins no rotation generation, which is how a retired key keeps verifying",
			header:  header{Alg: "EdDSA", Typ: "JWT"},
			claims:  base,
		},
		{
			name:    "unknown-kid",
			verdict: verdictReject,
			why:     "a kid naming no published key resolves to nothing; the refresh-once-then-decide rule must not turn into accept-anyway",
			header:  header{Alg: "EdDSA", Typ: "JWT", Kid: "k-not-published"},
			claims:  base,
		},
		{
			name:    "expired",
			verdict: verdictReject,
			why:     "exp is in the past. For a user token the TTL is still the only bound on a stolen credential; a machine token gained cnf plus the relay's nonce challenge in #153",
			header:  edHeader,
			claims:  with(func(c *Claims) { c.Exp = fixtureExpiredAt }),
		},
		{
			name:    "alg-hs256-eddsa-key",
			verdict: verdictReject,
			why:     "a header claiming HS256 over a real Ed25519 signature: the direction of algorithm confusion a Go issuer can express. Interop-strength only - see the fixture's header on what these alg cases do and do not pin",
			header:  header{Alg: "HS256", Typ: "JWT", Kid: kid},
			claims:  base,
		},
		{
			name:    "alg-none",
			verdict: verdictReject,
			why:     `alg "none" carrying a real signature: the label alone must disqualify, independently of whether the signature happens to be good`,
			header:  header{Alg: "none", Typ: "JWT", Kid: kid},
			claims:  base,
		},
		{
			name:     "alg-none-unsigned",
			verdict:  verdictReject,
			why:      `the classic unsecured-JWS attack in its real shape: alg "none" with an empty signature segment, which is what RFC 7515 says an unsecured token looks like`,
			header:   header{Alg: "none", Typ: "JWT", Kid: kid},
			claims:   base,
			unsigned: true,
		},
		{
			name:     "foreign-signature",
			verdict:  verdictReject,
			why:      "a well-formed token naming the published kid but signed by a key that is not in the JWKS: without this case, a verifier that never checked the signature would pass everything else here",
			header:   edHeader,
			claims:   base,
			signWith: foreign,
		},
		{
			name:    "aze-below-floor",
			verdict: verdictReject,
			why:     "the epoch floor revokes an unexpired token: aze below the principal's floor is refused (§4.3)",
			header:  edHeader,
			claims: with(func(c *Claims) {
				c.Sub = fixtureRevokedSub
				c.Aze = aze(fixtureEpochFloor - 1)
			}),
		},
		{
			name:    "aze-missing-below-floor",
			verdict: verdictReject,
			why:     "the subtle half of §4.3: once a floor exists for a principal, a token with no aze at all must fail, or omitting the claim is a way around revocation",
			header:  edHeader,
			claims:  with(func(c *Claims) { c.Sub = fixtureRevokedSub }),
		},
	}

	fixture := contractFixture{
		Note: "Token contract for cadre-api's issuer and verifier (go-services-migration §4.1). " +
			"Generated by internal/tokens; every verdict is asserted by internal/auth/contract_test.go, " +
			"and every header, claim set and signature is pinned independently of the generator by " +
			"internal/auth/contract_claims_test.go (#159). Keys are derived from fixed seeds in the " +
			"generator, so no private key material is committed.",
		Generator:   "services/api/internal/tokens/contract_test.go (regenerate: go test ./internal/tokens -run TestRelayContractFixtureIsCurrent -update)",
		Issuer:      fixtureIssuer,
		EpochFloors: map[string]int64{"user:" + fixtureRevokedSub: fixtureEpochFloor},
		JWKS:        signer.JWKS(),
		Tokens:      make([]contractToken, 0, len(specs)),
	}
	fixture.Audiences.User = fixtureUserAud
	fixture.Audiences.Machine = fixtureMachineAud

	seen := map[string]bool{}
	for _, s := range specs {
		if seen[s.name] {
			// A duplicated name would silently overwrite a case in the relay-side report and
			// make two rows look like one.
			t.Fatalf("duplicate fixture token name %q", s.name)
		}
		seen[s.name] = true
		if (s.verdict == verdictAccept) != (s.principal != nil) {
			t.Fatalf("%s: an accepted token needs the principal it must produce, a rejected one must not name one", s.name)
		}
		signWith := signer
		if s.signWith != nil {
			signWith = s.signWith
		}
		token, err := signWith.signRaw(s.header, s.claims)
		if err != nil {
			t.Fatalf("%s: sign: %v", s.name, err)
		}
		if s.unsigned {
			// Drop the signature, keeping the two encoded segments and the separator.
			token = token[:strings.LastIndex(token, ".")+1]
		}
		fixture.Tokens = append(fixture.Tokens, contractToken{
			Name:      s.name,
			Verdict:   s.verdict,
			Why:       s.why,
			Principal: s.principal,
			Token:     token,
		})
	}
	return fixture
}

func encodeFixture(t *testing.T, fixture contractFixture) []byte {
	t.Helper()
	encoded, err := json.MarshalIndent(fixture, "", "  ")
	if err != nil {
		t.Fatalf("marshal fixture: %v", err)
	}
	return append(encoded, '\n')
}

// TestRelayContractFixtureIsCurrent is the freshness fence: the committed bytes must be the
// bytes this generator produces today. Ed25519 signing is deterministic (RFC 8032) and every
// timestamp in the fixture is a constant, so "regenerating changes nothing" is a real
// assertion rather than a hope.
//
// Without it, a change to how this service builds a header or encodes a claim would leave
// the relay's test happily verifying tokens no running `cadre-api` mints any more - green on
// both sides, broken in production. Same pattern as packages/protocol/schema/generated.test.ts.
func TestRelayContractFixtureIsCurrent(t *testing.T) {
	want := encodeFixture(t, buildFixture(t))
	path := filepath.Clean(fixtureRelPath)

	if *updateFixture {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatalf("create testdata dir: %v", err)
		}
		if err := os.WriteFile(path, want, 0o644); err != nil {
			t.Fatalf("write fixture: %v", err)
		}
		t.Logf("wrote %s (%d bytes)", path, len(want))
		return
	}

	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v (regenerate with `go test ./internal/tokens -run %s -update`)", path, err, t.Name())
	}
	if string(got) != string(want) {
		// The diff is not printed: it is two 8 KB blobs of base64 that render as noise. The
		// per-token comparison below names what changed instead.
		t.Errorf("%s is stale; regenerate with `go test ./internal/tokens -run %s -update`", path, t.Name())
		reportFixtureDrift(t, got, want)
	}
}

// reportFixtureDrift turns a byte mismatch into a list of named differences, because
// "committed bytes != generated bytes" on its own does not say whether a token changed, a
// label changed, or the key rotated.
func reportFixtureDrift(t *testing.T, gotRaw, wantRaw []byte) {
	t.Helper()
	var got, want contractFixture
	if err := json.Unmarshal(gotRaw, &got); err != nil {
		t.Logf("committed fixture does not parse: %v", err)
		return
	}
	if err := json.Unmarshal(wantRaw, &want); err != nil {
		t.Logf("generated fixture does not parse: %v", err)
		return
	}
	if !slices.Equal(got.JWKS.Keys, want.JWKS.Keys) {
		t.Logf("jwks differs: committed %+v, generated %+v", got.JWKS.Keys, want.JWKS.Keys)
	}
	committed := map[string]contractToken{}
	for _, token := range got.Tokens {
		committed[token.Name] = token
	}
	for _, expected := range want.Tokens {
		actual, ok := committed[expected.Name]
		if !ok {
			t.Logf("token %q is missing from the committed fixture", expected.Name)
			continue
		}
		if actual.Token != expected.Token {
			t.Logf("token %q: signed form differs", expected.Name)
		}
		if actual.Verdict != expected.Verdict {
			t.Logf("token %q: verdict %q committed, %q generated", expected.Name, actual.Verdict, expected.Verdict)
		}
		delete(committed, expected.Name)
	}
	for name := range committed {
		t.Logf("token %q is in the committed fixture but no longer generated", name)
	}
}

// TestFixtureCorpusCoversBothVerdicts guards the fixture's usefulness rather than its
// contents: a corpus that drifted to all-accept (or all-reject) would still be "current" and
// would still pass on the relay side while proving nothing. The counts are deliberately not
// pinned - adding cases should not require editing a number - but the presence of both
// classes, and of the specific rules §4.1 turns on, is.
func TestFixtureCorpusCoversBothVerdicts(t *testing.T) {
	fixture := buildFixture(t)
	accepts, rejects := 0, 0
	names := map[string]string{}
	for _, token := range fixture.Tokens {
		switch token.Verdict {
		case verdictAccept:
			accepts++
		case verdictReject:
			rejects++
		default:
			t.Fatalf("token %q has verdict %q, want accept or reject", token.Name, token.Verdict)
		}
		if token.Why == "" {
			t.Errorf("token %q has no stated reason; an unlabelled case is a row nobody can triage", token.Name)
		}
		names[token.Name] = token.Verdict
	}
	if accepts < 2 {
		t.Errorf("only %d accepted tokens; without user *and* machine controls a reject-everything verifier passes", accepts)
	}
	if rejects < accepts {
		t.Errorf("%d rejects vs %d accepts: the rejections are the substance of this fixture", rejects, accepts)
	}
	// The rules §4.1 and §4.3 name. Listed explicitly so deleting a case is a failing test
	// rather than a quietly smaller corpus.
	for _, required := range []string{
		"user-valid", "machine-valid",
		"wrong-iss", "wrong-aud", "both-audiences", "unknown-kind",
		"missing-kid", "expired", "alg-hs256-eddsa-key", "alg-none-unsigned",
		"aze-below-floor", "aze-missing-below-floor", "aze-at-floor",
	} {
		if _, ok := names[required]; !ok {
			t.Errorf("fixture is missing the %q case", required)
		}
	}
}

// TestFixtureTokensAreVerifiableGoSide checks what the Go side alone can: that each token's
// signature and claims are what the label says, using only this package's own key.
//
// This is *not* a substitute for the relay-side test - it cannot be, since the whole point
// is that the verifier is in the other language, and a bug shared between a Go signer and a
// Go checker would cancel out. It catches the cheaper failure first: a fixture whose
// "accepted" token does not even decode, which would otherwise surface as an inscrutable
// vitest failure in another package.
func TestFixtureTokensAreVerifiableGoSide(t *testing.T) {
	fixture := buildFixture(t)
	// This used to require exactly one published key, and the point of that was "there is no
	// question which key signed the accepted tokens". A rotating signer publishes retiring keys
	// beside the active one (#995, 2b.3), so the same point is now stated against the shape:
	// the active key is first and is the fixture signer's, no kid appears twice, and every
	// accepted token is signed by the active key and by no other published key.
	signer, err := NewSignerFromSeed(fixtureSeed[:])
	if err != nil {
		t.Fatalf("signer from fixture seed: %v", err)
	}
	if len(fixture.JWKS.Keys) == 0 || fixture.JWKS.Keys[0].Kid != signer.Kid() {
		t.Fatalf("fixture publishes %+v; the first key must be the active one, kid %q", fixture.JWKS.Keys, signer.Kid())
	}
	kids := map[string]bool{}
	for _, key := range fixture.JWKS.Keys {
		if kids[key.Kid] {
			t.Fatalf("kid %q is published twice; a verifier's key set refuses that", key.Kid)
		}
		kids[key.Kid] = true
	}
	published := fixture.JWKS.Keys[0]
	retiring := fixture.JWKS.Keys[1:]
	for _, token := range fixture.Tokens {
		if token.Verdict != verdictAccept {
			continue
		}
		t.Run(token.Name, func(t *testing.T) {
			if !verifyTokenSignature(t, token.Token, published.X) {
				t.Fatalf("the committed token does not verify against the published key: the fixture would fail on the relay side for a reason no label explains")
			}
			for _, key := range retiring {
				if verifyTokenSignature(t, token.Token, key.X) {
					t.Errorf("the token also verifies under retiring key %q, which must never sign", key.Kid)
				}
			}
			h, claims := decodeToken(t, token.Token)
			if h.Alg != "EdDSA" || h.Kid != published.Kid {
				t.Errorf("header %+v: an accepted token must be EdDSA under the published kid %q", h, published.Kid)
			}
			if claims.Iss != fixture.Issuer {
				t.Errorf("iss %q, want %q", claims.Iss, fixture.Issuer)
			}
			if token.Principal == nil || claims.Sub != token.Principal.ID || claims.Kind != token.Principal.Kind {
				t.Errorf("claims %+v do not match the promised principal %+v", claims, token.Principal)
			}
			wantAud := fixture.Audiences.User
			if claims.Kind == string(KindMachine) {
				wantAud = fixture.Audiences.Machine
			}
			if claims.Aud != wantAud {
				t.Errorf("aud %v, want %q for kind %q", claims.Aud, wantAud, claims.Kind)
			}
			if claims.Exp <= fixtureIssuedAt {
				t.Errorf("exp %d is not in the future relative to the fixture's clock", claims.Exp)
			}
		})
	}
}
