package relay

import "testing"

// The fence's decision table, as a pure function.
//
// Every case here is reachable through a Postgres transaction and *none* of them needs one, which
// is the argument for DecideFenceClaim being a function rather than a branch inside
// ClaimMachineFence: a decision table that can only be exercised through a database is a decision
// table with three cases tested and five written.
//
// The rows are `packages/relay/src/fence.ts`'s, including the two that look wrong until you read
// why: an epoch-0 claim against an unclaimed fence is `claimed` (a daemon whose counter file is
// still at 0 must be admitted, not fenced by its own absence), and the same writer re-presenting
// its own lease is `held` rather than `fenced` (a reconnect must not lock itself out).
func TestDecideFenceClaim(t *testing.T) {
	t.Parallel()
	writer := func(id string) *string { return &id }

	cases := []struct {
		name    string
		current FenceState
		claim   FenceClaim
		want    FenceOutcome
	}{
		{
			name:    "a first claim on an unclaimed fence takes the lease",
			current: FenceState{FenceEpoch: 0},
			claim:   FenceClaim{FenceEpoch: 1, WriterID: "w-a"},
			want:    FenceClaimed,
		},
		{
			name:    "an epoch-0 first claim is admitted rather than fenced by its own sentinel",
			current: FenceState{FenceEpoch: 0},
			claim:   FenceClaim{FenceEpoch: 0, WriterID: "w-zero"},
			want:    FenceClaimed,
		},
		{
			name:    "a strictly higher epoch takes the lease from another writer",
			current: FenceState{FenceEpoch: 4, WriterID: writer("w-a")},
			claim:   FenceClaim{FenceEpoch: 5, WriterID: "w-b"},
			want:    FenceClaimed,
		},
		{
			name:    "the same process re-presenting its own lease is held, not fenced",
			current: FenceState{FenceEpoch: 3, WriterID: writer("w-a")},
			claim:   FenceClaim{FenceEpoch: 3, WriterID: "w-a"},
			want:    FenceHeld,
		},
		{
			name:    "a colliding epoch from a different process is fenced",
			current: FenceState{FenceEpoch: 2, WriterID: writer("w-a")},
			claim:   FenceClaim{FenceEpoch: 2, WriterID: "w-b"},
			want:    FenceFenced,
		},
		{
			name:    "a lower epoch is fenced",
			current: FenceState{FenceEpoch: 5, WriterID: writer("w-b")},
			claim:   FenceClaim{FenceEpoch: 4, WriterID: "w-a"},
			want:    FenceFenced,
		},
		{
			name: "a pre-F1 row with an epoch but no writer id yields to a claim at the same epoch",
			// The migration that added the columns defaulted `fenceEpoch` to 0 and left
			// `fenceWriterId` NULL, and a backfill could raise the first without the second. A
			// claim must not be refused by a holder that does not exist.
			current: FenceState{FenceEpoch: 7},
			claim:   FenceClaim{FenceEpoch: 7, WriterID: "w-a"},
			want:    FenceClaimed,
		},
		{
			name:    "an empty writer id on record is a holder, not an absence",
			current: FenceState{FenceEpoch: 1, WriterID: writer("")},
			claim:   FenceClaim{FenceEpoch: 1, WriterID: "w-a"},
			want:    FenceFenced,
		},
	}

	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			t.Parallel()
			if got := DecideFenceClaim(testCase.current, testCase.claim); got != testCase.want {
				t.Errorf("DecideFenceClaim(%+v, %+v) = %q, want %q",
					testCase.current, testCase.claim, got, testCase.want)
			}
		})
	}
}
