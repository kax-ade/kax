package writergen

import (
	"strings"
	"testing"
)

// The decision table. Pure, so it runs on a machine with no Postgres -- which is the point of
// separating it from the transaction, exactly as fence.ts separates decideFenceClaim from the
// store method that wraps it.
func TestDecide(t *testing.T) {
	for _, tc := range []struct {
		name    string
		current State
		claim   Claim
		want    Verdict
	}{
		{
			name:    "the holder at the current generation may write",
			current: State{Generation: 1, Holder: ServiceRelay},
			claim:   Claim{Generation: 1, Holder: ServiceRelay},
			want:    VerdictCurrent,
		},
		{
			name:    "after a handoff the new holder may write",
			current: State{Generation: 2, Holder: ServiceAPI},
			claim:   Claim{Generation: 2, Holder: ServiceAPI},
			want:    VerdictCurrent,
		},
		{
			// The case the whole mechanism exists for: an old relay pod still serving after a
			// rolling deploy, holding a generation that has been superseded.
			name:    "a superseded writer is stale",
			current: State{Generation: 2, Holder: ServiceAPI},
			claim:   Claim{Generation: 1, Holder: ServiceRelay},
			want:    VerdictStale,
		},
		{
			// Reported as stale rather than foreign even though the holder also differs,
			// because that is what a routine cutover looks like and an operator should not be
			// sent hunting a duplicate-writer incident.
			name:    "generation is compared before holder",
			current: State{Generation: 5, Holder: ServiceAPI},
			claim:   Claim{Generation: 3, Holder: ServiceRelay},
			want:    VerdictStale,
		},
		{
			// A writer cannot promote itself by presenting a bigger number, or the mechanism
			// would be advisory rather than enforcing.
			name:    "a generation newer than the record is refused, not trusted",
			current: State{Generation: 1, Holder: ServiceRelay},
			claim:   Claim{Generation: 2, Holder: ServiceAPI},
			want:    VerdictAhead,
		},
		{
			name:    "the right generation held by another service is foreign",
			current: State{Generation: 2, Holder: ServiceAPI},
			claim:   Claim{Generation: 2, Holder: ServiceRelay},
			want:    VerdictForeign,
		},
		{
			name:    "a far-future generation is still merely ahead",
			current: State{Generation: 1, Holder: ServiceRelay},
			claim:   Claim{Generation: 9_999, Holder: ServiceAPI},
			want:    VerdictAhead,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := Decide(tc.current, tc.claim); got != tc.want {
				t.Errorf("Decide(%+v, %+v) = %q, want %q", tc.current, tc.claim, got, tc.want)
			}
		})
	}
}

// Exactly one verdict permits a write. A future verdict added without a decision about
// whether it may write would otherwise default to "no" silently, which is the safe direction
// but should still be deliberate.
func TestOnlyCurrentPermitsAWrite(t *testing.T) {
	for _, verdict := range []Verdict{VerdictStale, VerdictAhead, VerdictForeign} {
		if verdict.OK() {
			t.Errorf("%q permits a write", verdict)
		}
	}
	if !VerdictCurrent.OK() {
		t.Error("the current holder is not permitted to write")
	}
}

// Retry policy: only a missing cutover is worth retrying. Retrying a stale or foreign refusal
// turns a clean refusal into a hot loop against the database, and cannot ever succeed.
func TestOnlyAheadIsRetryable(t *testing.T) {
	for _, tc := range []struct {
		verdict Verdict
		want    bool
	}{
		{VerdictAhead, true},
		{VerdictStale, false},
		{VerdictForeign, false},
	} {
		refusal := &Refusal{Group: GroupIdentity, Verdict: tc.verdict}
		if got := refusal.Retryable(); got != tc.want {
			t.Errorf("Refusal{%q}.Retryable() = %v, want %v", tc.verdict, got, tc.want)
		}
	}
}

// A refused cutover must be diagnosable from the error alone.
func TestRefusalNamesBothSidesOfTheComparison(t *testing.T) {
	refusal := &Refusal{
		Group:   GroupIdentity,
		Verdict: VerdictStale,
		Claimed: Claim{Generation: 1, Holder: ServiceRelay},
		Current: State{Generation: 2, Holder: ServiceAPI},
	}
	message := refusal.Error()
	for _, want := range []string{
		"identity", "stale", "generation 1", string(ServiceRelay), "generation 2", string(ServiceAPI),
	} {
		if !strings.Contains(message, want) {
			t.Errorf("the refusal never mentions %q:\n%s", want, message)
		}
	}
}

// The schema is interpolated into every statement this Store builds, so the constructor
// validates it rather than trusting that it arrived through internal/config.
//
// It used to check only for the empty string, which left `NewStore("public")` and
// `NewStore("information_schema")` accepted: a Store whose every statement names a schema Prisma
// or Postgres owns. The main path validates first, so this is defence in depth -- but it is the
// injection boundary, and one that rests on the caller having come through the right door.
func TestNewStoreRefusesASchemaItCannotSafelyInterpolate(t *testing.T) {
	for _, name := range []string{
		"",
		"public",
		"information_schema",
		"pg_catalog",
		`api; DROP TABLE "User"`,
		`api"`,
		"API",
		"api-two",
		"2api",
	} {
		t.Run(name, func(t *testing.T) {
			defer func() {
				if recover() == nil {
					t.Errorf("NewStore accepted schema %q", name)
				}
			}()
			_ = NewStore(name)
		})
	}
	// The control: a name that is safe must still build one.
	if NewStore("api") == nil {
		t.Error("NewStore rejected a valid schema")
	}
}
