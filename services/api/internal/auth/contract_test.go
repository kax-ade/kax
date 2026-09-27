package auth

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

/*
The verifier meets the committed token corpus.

`services/api/testdata/relay-contract.json` was written for spec 2b so that a Go *issuer* and
a TypeScript *verifier* could be proved to agree. The verdicts were derived from the TypeScript
relay's `auth.ts` and asserted token for token by its own test suite -- which is what used to
make this file strong: a rule this verifier got wrong showed up as a disagreement with a file it
could not edit into agreement.

**That is no longer true, and the property had to be replaced rather than assumed.** The
TypeScript relay was deleted (#112), so the issuer, the fixture, `-update`, and this verifier are
now one codebase: a signer that drifted could regenerate the fixture and every check here would
agree with it. The independent party is now contract_claims_test.go (#159), which holds the
committed file against keys, thumbprints, headers, claim sets, verdicts, and signatures written
out and derived there with the standard library alone. Changing either side fails one of the two
fences: the signer against that table, a hand edit against the freshness test in
internal/tokens.

That is what "do not weaken the relay's rules" means operationally: the nine rule-strength
cases (`wrong-iss`, `both-audiences`, the two kind/audience crossings, `unknown-kind`,
`kind-wrong-case`, `missing-kid`, `aze-below-floor`, `aze-missing-below-floor`) each die if
exactly one check here is deleted, because each has an accepted counterpart differing in that
one respect. The fixture's own header documents which cases have that property and which are
merely interop-strength; that classification was measured against the relay's verifier by
single-site mutation, and it transfers to this one because the rules are the same rules.

What the fixture cannot cover is in verify_test.go: the shapes a Go *signer* cannot produce
(a real HS256 token, a `crit` header, a non-canonical base64 segment) and the rules this
verifier holds more tightly than the relay does.
*/

const fixtureRelPath = "../../testdata/relay-contract.json"

type contractFixture struct {
	Issuer    string `json:"issuer"`
	Audiences struct {
		User    string `json:"user"`
		Machine string `json:"machine"`
	} `json:"audiences"`
	// EpochFloors is keyed `kind:id`, the same composite key the relay's EpochFloor uses and
	// for the same reason: user and machine ids are drawn from one space in two tables.
	EpochFloors map[string]int64 `json:"epochFloors"`
	JWKS        tokens.JWKS      `json:"jwks"`
	Tokens      []contractToken  `json:"tokens"`
}

type contractToken struct {
	Name      string             `json:"name"`
	Verdict   string             `json:"verdict"`
	Why       string             `json:"why"`
	Principal *contractPrincipal `json:"principal,omitempty"`
	Token     string             `json:"token"`
}

type contractPrincipal struct {
	Kind string `json:"kind"`
	ID   string `json:"id"`
	Aze  *int64 `json:"aze,omitempty"`
}

// mapFloor is an EpochFloor over the fixture's table. Absent means epoch 0, which is "never
// bumped, so nothing is revoked" -- see the EpochFloor doc.
type mapFloor map[string]int64

func (m mapFloor) FloorFor(_ context.Context, kind tokens.Kind, id string) (int64, error) {
	return m[string(kind)+":"+id], nil
}

func (m mapFloor) DeviceFloor(_ context.Context, id string) (int64, error) {
	return m["device:"+id], nil
}

func loadFixture(t *testing.T) contractFixture {
	t.Helper()
	raw, err := os.ReadFile(filepath.Clean(fixtureRelPath))
	if err != nil {
		t.Fatalf("read the contract fixture: %v", err)
	}
	var fixture contractFixture
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatalf("parse the contract fixture: %v", err)
	}
	if len(fixture.Tokens) == 0 {
		t.Fatal("the contract fixture carries no tokens")
	}
	return fixture
}

// fixtureVerifier builds the verifier the fixture describes: its key set, its issuer, its
// audiences, its floors, and a clock between the fixture's `iat` and its `exp`.
func fixtureVerifier(t *testing.T, fixture contractFixture) *Verifier {
	t.Helper()
	keys, err := NewKeySet(fixture.JWKS)
	if err != nil {
		t.Fatalf("build the key set from the fixture JWKS: %v", err)
	}
	verifier, err := NewVerifier(VerifierConfig{
		Keys:            keys,
		Issuer:          fixture.Issuer,
		UserAudience:    fixture.Audiences.User,
		MachineAudience: fixture.Audiences.Machine,
		Floor:           mapFloor(fixture.EpochFloors),
		// 2026-01-02, one day after the fixture's `iat` and far short of its `exp`. Fixed
		// rather than time.Now so the suite does not start failing on a future date.
		Now: func() time.Time { return time.Unix(1767312000, 0).UTC() },
	})
	if err != nil {
		t.Fatalf("build the verifier: %v", err)
	}
	return verifier
}

// TestContractVerdicts is the whole corpus, token by token.
func TestContractVerdicts(t *testing.T) {
	fixture := loadFixture(t)
	verifier := fixtureVerifier(t, fixture)

	for _, token := range fixture.Tokens {
		t.Run(token.Name, func(t *testing.T) {
			principal, err := verifier.Verify(context.Background(), token.Token)
			switch token.Verdict {
			case "accept":
				if err != nil {
					t.Fatalf("rejected a token the contract accepts (%s): %v", token.Why, err)
				}
				if token.Principal == nil {
					t.Fatal("the fixture accepts this token but names no principal")
				}
				if string(principal.Kind) != token.Principal.Kind || principal.ID != token.Principal.ID {
					t.Errorf("principal %+v, want kind %q id %q",
						principal, token.Principal.Kind, token.Principal.ID)
				}
				switch {
				case token.Principal.Aze == nil && principal.Aze != nil:
					t.Errorf("surfaced aze %d for a token that carries none", *principal.Aze)
				case token.Principal.Aze != nil && principal.Aze == nil:
					t.Errorf("dropped the aze claim; the contract expects %d", *token.Principal.Aze)
				case token.Principal.Aze != nil && *principal.Aze != *token.Principal.Aze:
					t.Errorf("aze %d, want %d", *principal.Aze, *token.Principal.Aze)
				}
			case "reject":
				if err == nil {
					t.Fatalf("accepted a token the contract rejects: %s", token.Why)
				}
				if !isRejection(err) {
					t.Errorf("rejected for the wrong class of reason (%v); a bad token must be a "+
						"rejection, not an availability failure", err)
				}
			default:
				t.Fatalf("unknown verdict %q", token.Verdict)
			}
		})
	}
}

// TestContractCorpusIsStillLoadBearing guards against the corpus quietly shrinking. Without
// it, deleting the fixture's rejection cases would leave this file green while proving that
// one happy path works.
func TestContractCorpusIsStillLoadBearing(t *testing.T) {
	fixture := loadFixture(t)
	verdicts := map[string]string{}
	accepts, rejects := 0, 0
	for _, token := range fixture.Tokens {
		verdicts[token.Name] = token.Verdict
		switch token.Verdict {
		case "accept":
			accepts++
		case "reject":
			rejects++
		}
	}
	if accepts < 2 || rejects < accepts {
		t.Errorf("%d accepts / %d rejects: the rejections are the substance of this corpus",
			accepts, rejects)
	}
	// The rule-strength cases, named. Each dies if exactly one check in verify.go is deleted.
	for _, required := range []string{
		"wrong-iss", "both-audiences",
		"machine-token-with-user-audience", "user-token-with-uplink-audience",
		"unknown-kind", "kind-wrong-case", "missing-kid",
		"aze-below-floor", "aze-missing-below-floor", "aze-at-floor",
	} {
		if verdicts[required] == "" {
			t.Errorf("the fixture no longer carries the %q case, so that rule is unpinned here", required)
		}
	}
}

// TestContractMachineTokenIsAcceptedButNotAUser separates the two halves of §4.1 that the
// fixture states as one: `machine-valid` is a *verifiable* token, and it must still be
// refused by the middleware that guards a product route.
func TestContractMachineTokenIsAcceptedButNotAUser(t *testing.T) {
	fixture := loadFixture(t)
	verifier := fixtureVerifier(t, fixture)

	var machineToken string
	for _, token := range fixture.Tokens {
		if token.Name == "machine-valid" {
			machineToken = token.Token
		}
	}
	if machineToken == "" {
		t.Fatal("the fixture no longer carries machine-valid")
	}

	principal, err := verifier.Verify(context.Background(), machineToken)
	if err != nil {
		t.Fatalf("a machine token must verify -- it is the uplink credential: %v", err)
	}
	if principal.Kind != tokens.KindMachine {
		t.Fatalf("kind %q, want machine", principal.Kind)
	}
	if principal.IsUser() {
		t.Error("a machine principal reports itself as a user, which is the confused deputy §4.1 names")
	}
}

// TestFixturePathIsTheSharedOne is a cheap guard on the one string tying three test suites
// together: if this file ever pointed at a copy, the Go verifier would agree with a corpus
// nobody else reads.
func TestFixturePathIsTheSharedOne(t *testing.T) {
	if !strings.HasSuffix(filepath.ToSlash(filepath.Clean(fixtureRelPath)), "testdata/relay-contract.json") {
		t.Errorf("fixture path %q is not the shared contract file", fixtureRelPath)
	}
}
