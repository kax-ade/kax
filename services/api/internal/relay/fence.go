package relay

import "time"

// F1 -- cross-host identity fencing (bundled-daemon design §15), ported from
// `packages/relay/src/fence.ts`.
//
// A state dir copied onto a second host (a restored backup, a cloned VM, a synced home dir) gives
// both hosts the same machine keypair and the same `machineId`. No local check can see across
// hosts, so the relay is the only place the two writers can be ordered.
//
// The lease is a pair: `fenceEpoch`, a counter in the daemon's state dir bumped on every start, and
// `writerId`, a random minted per daemon process. The epoch alone is not enough -- both hosts copied
// the same counter, so their epochs collide -- and the writer id alone carries no order. Together
// they give last-writer-wins with exactly one writer admitted at a time.
//
// Split of authority: the mark may only be **raised** over the machine-authenticated uplink socket
// (`uplink.hello`, principal kind "machine"). Nothing else in this relay advances it.
//
// # Why this is a function and not a method on the store
//
// `docs/superpowers/notes/2026-08-15-relay-duplicated-invariants.md` names this as the pattern to
// port toward, and the TypeScript keeps `decideFenceClaim` out of the store deliberately. The rule
// is a total function of two values, and a rule that lives inside a transaction can only be tested
// through one: every case below would otherwise need a Postgres, which is how a decision table
// ends up with three cases tested and five written. The transaction's job is to make the *read* and
// the *write* one atomic step; deciding what the answer is, is this function's.

// FenceState is the mark on record for one machine.
type FenceState struct {
	FenceEpoch int
	// WriterID is nil when nothing holds the lease: an epoch-0 sentinel, or a `MachineFence` row
	// that predates F1. Distinct from the empty string, because a claim from a writer whose id is
	// "" is refused by the payload schema and would otherwise read as "unclaimed".
	WriterID *string
}

// FenceClaim is what an uplink presented.
type FenceClaim struct {
	FenceEpoch int
	WriterID   string
}

// FenceOutcome is decideFenceClaim's verdict.
type FenceOutcome string

const (
	// FenceClaimed -- the claim takes the lease: strictly newer, or nothing held it yet.
	FenceClaimed FenceOutcome = "claimed"
	// FenceHeld -- the same process re-presenting its own lease. A reconnect must not be locked
	// out, which is why refusing a second concurrent uplink outright is the wrong design (§15).
	FenceHeld FenceOutcome = "held"
	// FenceFenced -- a lower epoch, or an equal epoch from a different process.
	FenceFenced FenceOutcome = "fenced"
)

// DecideFenceClaim is `fence.ts`'s decideFenceClaim, line for line.
func DecideFenceClaim(current FenceState, claim FenceClaim) FenceOutcome {
	if claim.FenceEpoch > current.FenceEpoch {
		return FenceClaimed
	}
	if claim.FenceEpoch < current.FenceEpoch {
		return FenceFenced
	}
	if current.WriterID == nil {
		return FenceClaimed // epoch 0 sentinel, or a pre-F1 row
	}
	if *current.WriterID == claim.WriterID {
		return FenceHeld
	}
	return FenceFenced
}

// MachineFence is a `public."MachineFence"` row, plus the two nulls the unclaimed default carries.
type MachineFence struct {
	MachineID     string
	FenceEpoch    int
	WriterID      *string
	ClaimedAt     *time.Time
	ConflictCount int
	ConflictAt    *time.Time
}

// state narrows a row to what the decision reads.
func (f MachineFence) state() FenceState {
	return FenceState{FenceEpoch: f.FenceEpoch, WriterID: f.WriterID}
}

// FenceClaimInput is one uplink's claim, with the clock the caller read.
//
// `Now` is a parameter rather than `time.Now()` inside the store, for the same reason the
// TypeScript passes one: the claim and the conflict record must stamp the same instant, and a test
// that cannot fix the clock can only assert that a timestamp is "recent".
type FenceClaimInput struct {
	MachineID  string
	FenceEpoch int
	WriterID   string
	Now        time.Time
}

// FenceClaimResult is what the store did.
type FenceClaimResult struct {
	Outcome FenceOutcome
	Fence   MachineFence
	// SupersededWriterID names the process that held the lease before a `claimed` took it from
	// them, and is nil otherwise -- including for the ordinary case of a daemon restarting with a
	// higher epoch on the same host but a fresh writer id... which is *not* distinguishable from a
	// second host here, and is not meant to be. What distinguishes them is whether a second uplink
	// is still live, which the caller checks (see fenceOtherUplinks).
	SupersededWriterID *string
}
