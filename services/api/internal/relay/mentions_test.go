package relay

// The durable @-mention index: the uplink decode, the store's replace semantics, and the two seeds.
//
// See `docs/superpowers/specs/2026-08-27-at-mentions-design.md` §Phase 2. The property most of these
// turn on is that the daemon's map is **complete and replaces** — which is what makes a cleared badge
// clear, and also what makes an un-seeded restart able to wipe the table.

import (
	"context"
	"testing"
)

func TestDecodeUplinkMentionState(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		raw  string
		bad  bool
		// want is the decoded map; nil means "expect a nil map", which is not the same as empty.
		want map[string]int
		from string
	}{
		{
			name: "a count for one user",
			raw:  `{"type":"uplink.mention.state","sessionId":"s-1","pending":{"u-2":2}}`,
			want: map[string]int{"u-2": 2},
		},
		{
			// The payload that must survive: an emptied map is how every badge in a session is told
			// to clear, so reading it as "nothing to do" would leave counts standing for ever.
			name: "an emptied map is meaningful and stays non-nil",
			raw:  `{"type":"uplink.mention.state","sessionId":"s-1","pending":{}}`,
			want: map[string]int{},
		},
		{
			// And the one that must not be confused with it: no member at all is a sender this
			// build does not understand, not a clear.
			name: "an absent pending member decodes to nil, not to empty",
			raw:  `{"type":"uplink.mention.state","sessionId":"s-1"}`,
			want: nil,
		},
		{
			name: "the sender is carried when stated",
			raw:  `{"type":"uplink.mention.state","sessionId":"s-1","pending":{"u-2":1},"from":"u-1"}`,
			want: map[string]int{"u-2": 1},
			from: "u-1",
		},
		{
			name: "a session id is required",
			raw:  `{"type":"uplink.mention.state","pending":{"u-2":1}}`,
			bad:  true,
		},
		{
			// The writer drops zeroes, so a zero arriving here means the two sides disagree about
			// the contract. Refused rather than repaired, or the disagreement stays hidden.
			name: "a zero count is refused rather than silently dropped",
			raw:  `{"type":"uplink.mention.state","sessionId":"s-1","pending":{"u-2":0}}`,
			bad:  true,
		},
		{
			name: "a negative count is refused",
			raw:  `{"type":"uplink.mention.state","sessionId":"s-1","pending":{"u-2":-1}}`,
			bad:  true,
		},
		{
			name: "a fractional count is refused rather than truncated",
			raw:  `{"type":"uplink.mention.state","sessionId":"s-1","pending":{"u-2":1.5}}`,
			bad:  true,
		},
		{
			name: "an empty user id is refused",
			raw:  `{"type":"uplink.mention.state","sessionId":"s-1","pending":{"":1}}`,
			bad:  true,
		},
		{
			// Strict like every other optional member in this decoder; see `optionalString`.
			name: "a malformed sender fails the payload rather than reading as absent",
			raw:  `{"type":"uplink.mention.state","sessionId":"s-1","pending":{"u-2":1},"from":7}`,
			bad:  true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got, err := DecodeUplinkMessage([]byte(tc.raw))
			if tc.bad {
				if err == nil {
					t.Fatalf("expected a refusal, got %+v", got)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected refusal: %v", err)
			}
			if got.Kind != UplinkMentionStateKind {
				t.Fatalf("kind = %q, want %q", got.Kind, UplinkMentionStateKind)
			}
			if tc.want == nil {
				if got.Pending != nil {
					t.Fatalf("pending = %v, want nil (absent is not empty)", got.Pending)
				}
			} else {
				if got.Pending == nil {
					t.Fatal("pending = nil, want a non-nil map (empty is not absent)")
				}
				if len(got.Pending) != len(tc.want) {
					t.Fatalf("pending = %v, want %v", got.Pending, tc.want)
				}
				for userID, count := range tc.want {
					if got.Pending[userID] != count {
						t.Fatalf("pending[%q] = %d, want %d", userID, got.Pending[userID], count)
					}
				}
			}
			if got.MentionFrom != tc.from {
				t.Fatalf("from = %q, want %q", got.MentionFrom, tc.from)
			}
		})
	}
}

func TestFixtureMentionStoreReplaces(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := NewFixtureStore(Fixture{}).Registry()

	write := func(pending map[string]int) {
		t.Helper()
		if err := store.ReplaceSessionMentions(ctx, SessionMentions{
			MachineID: "m-1", SessionID: "s-1", Pending: pending, From: "u-1",
		}); err != nil {
			t.Fatalf("write: %v", err)
		}
	}

	write(map[string]int{"u-2": 2, "u-3": 1})
	if got := store.mentionsForUser("u-2"); len(got) != 1 || got[0].Count != 2 {
		t.Fatalf("u-2 = %+v, want one row with count 2", got)
	}
	if got := store.mentionsForUser("u-3"); len(got) != 1 || got[0].From != "u-1" {
		t.Fatalf("u-3 = %+v, want one row naming its sender", got)
	}

	// **Replace, not merge.** u-3 is absent from the new map, so u-3 is owed nothing — this is the
	// one behaviour a badge's clearing rests on, and a merging store would leave it stuck.
	write(map[string]int{"u-2": 1})
	if got := store.mentionsForUser("u-3"); len(got) != 0 {
		t.Fatalf("u-3 = %+v, want nothing: absent from the new map means cleared", got)
	}
	if got := store.mentionsForUser("u-2"); len(got) != 1 || got[0].Count != 1 {
		t.Fatalf("u-2 = %+v, want the new count", got)
	}

	// An emptied map clears the session entirely.
	write(map[string]int{})
	if got := store.mentionsForUser("u-2"); len(got) != 0 {
		t.Fatalf("u-2 = %+v, want nothing after an emptied map", got)
	}
	if got := store.mentionsForMachine("m-1"); len(got) != 0 {
		t.Fatalf("machine = %+v, want no sessions", got)
	}
}

func TestFixtureMentionStoreDropsNonPositiveCounts(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := NewFixtureStore(Fixture{}).Registry()
	if err := store.ReplaceSessionMentions(ctx, SessionMentions{
		MachineID: "m-1", SessionID: "s-1", Pending: map[string]int{"u-2": 0, "u-3": -4, "u-4": 1},
	}); err != nil {
		t.Fatalf("write: %v", err)
	}
	// A stored zero would be a second spelling of "nothing outstanding", and Postgres refuses one
	// outright (`Mention_count_check`). The fixture has to agree or it would let a stuck-at-zero
	// badge pass the conformance suite.
	for _, userID := range []string{"u-2", "u-3"} {
		if got := store.mentionsForUser(userID); len(got) != 0 {
			t.Fatalf("%s = %+v, want nothing", userID, got)
		}
	}
	if got := store.mentionsForUser("u-4"); len(got) != 1 {
		t.Fatalf("u-4 = %+v, want its row kept", got)
	}
}

func TestFixtureMentionsSpanMachines(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store := NewFixtureStore(Fixture{}).Registry()
	for _, machineID := range []string{"m-2", "m-1"} {
		if err := store.ReplaceSessionMentions(ctx, SessionMentions{
			MachineID: machineID, SessionID: "s-" + machineID, Pending: map[string]int{"u-2": 1},
		}); err != nil {
			t.Fatalf("write: %v", err)
		}
	}
	// The cross-machine read Phase 1 could not do at all: one query, no session attachment, no live
	// daemon on either machine.
	got := store.mentionsForUser("u-2")
	if len(got) != 2 {
		t.Fatalf("rows = %+v, want one per machine", got)
	}
	// Sorted, so a client rendering more than one row is not reshuffled per reconnect.
	if got[0].MachineID != "m-1" || got[1].MachineID != "m-2" {
		t.Fatalf("rows = %+v, want machine order", got)
	}
	// And scoped: one machine's seed never carries another's.
	if seed := store.mentionsForMachine("m-1"); len(seed) != 1 {
		t.Fatalf("seed = %+v, want only m-1's session", seed)
	}
}
