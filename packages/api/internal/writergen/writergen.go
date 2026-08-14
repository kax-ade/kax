// Package writergen is the database-enforced writer generation of §10.1: how ownership of a
// table group transfers from `cadre-relay` to `cadre-api` without ever having two writers.
//
// # The problem it solves
//
// A routing flip is not a writer flip. Under a rolling deploy old relay pods keep serving
// after Caddy's route changes, and a request admitted before the flip can commit after Go has
// started writing. Two writers on one table group is precisely what the migration claims to
// avoid, and no amount of deployment ordering fixes it, because the two services do not share
// a clock or an admission gate. The database does. So ownership is a row, every writer asserts
// its generation **in the same transaction as its write**, and a stale writer's commit fails
// rather than racing.
//
// # Shape, and why it copies the relay's fence
//
// This is modelled on `decideFenceClaim` / `verifyPresentedLease` in
// `packages/relay/src/fence.ts`, which the duplicated-invariant inventory names as the
// pattern to port toward: **a shared pure decision, with only the transaction duplicated.**
// The comparison lives in Decide, a total function over two structs with no database, no
// clock and no I/O, so it is exhaustively table-testable; Store.AssertWriter does nothing but
// acquire the row under lock, call Decide, and translate the verdict. When the Go relay
// arrives (spec 6) the second implementation duplicates the ~10-line transaction and shares
// this function, rather than reimplementing the ordering rules and drifting from them.
//
// The vocabulary is deliberately the fence's four-valued one rather than a boolean, for the
// same reason: "refused" collapses three operationally distinct situations -- superseded,
// not-yet-established, and two services claiming one generation -- and an operator debugging
// a failed cutover needs to know which.
package writergen

import "fmt"

// TableGroup names a set of tables whose ownership transfers atomically.
//
// A group, not a table, because a group is the unit that must flip together: transferring
// `User` without `Device` would leave a foreign key with a writer on each side, and §10.1's
// cutover ("stop admission -> drain -> bump -> enable") has no meaning for half a constraint.
type TableGroup string

// GroupIdentity is the group this slice creates: the identity tables in `public` that
// `cadre-api` reads and the relay still writes (`User`, `Device`, `RefreshToken`, and the rest
// of the account surface).
const GroupIdentity TableGroup = "identity"

// Service is a writer's identity, and a closed vocabulary rather than free text.
//
// Closed because of what an invented holder does at the moment it is *written*. A bump naming
// `cadre-ap1` commits a higher generation held by a service that does not exist, so both real
// services are now stale and neither can write the group -- an outage recoverable only by an
// operator who works out that the record names a typo. Nothing in the resulting state says
// which of the two spellings was meant. Store.Bump therefore refuses a Service that is not
// Known; see the check there for why a *claim* is deliberately not held to the same rule.
//
// A named type rather than a bare string so the vocabulary is visible in every signature; the
// validation is what actually closes it, since Go lets any string constant convert.
type Service string

// The only legitimate holders. These match the values seeded by migration 00001 and used in
// the relay's own logs.
const (
	ServiceRelay Service = "cadre-relay"
	ServiceAPI   Service = "cadre-api"
)

// knownServices is the closed set. A new writer arrives here, in one place, alongside the
// migration that would hand it a generation.
var knownServices = map[Service]struct{}{
	ServiceRelay: {},
	ServiceAPI:   {},
}

// Known reports whether this is a service the deployment actually runs.
func (s Service) Known() bool {
	_, ok := knownServices[s]
	return ok
}

// KnownServices lists the vocabulary, for an error message that tells an operator what the
// valid spellings are instead of only that theirs was wrong.
func KnownServices() []Service {
	// Ordered rather than ranged over the map, so the message is stable between runs.
	return []Service{ServiceAPI, ServiceRelay}
}

// State is the generation currently on record for a group.
type State struct {
	// Generation is monotonic and starts at 1. Never decremented -- a reverse handoff (§10.1
	// point 3 keeps rollback available for a release) is a *bump* that changes Holder back,
	// because decrementing would let a superseded writer's assertion start matching again,
	// which is the ABA case the fence design exists to refuse.
	Generation int64
	// Holder is the service permitted to write the group at this generation. Read from the
	// database, so it is whatever is stored there -- a value outside the vocabulary is
	// represented faithfully and compared as unequal, rather than being coerced or rejected on
	// the read path where the only effect would be to refuse every writer with a less specific
	// error.
	Holder Service
}

// Claim is what a writer presents: the generation it believes is current, and who it is.
type Claim struct {
	Generation int64
	Holder     Service
}

// Verdict is the four-valued outcome, mirroring verifyPresentedLease's holder/ahead/stale/
// not-holder.
type Verdict string

const (
	// VerdictCurrent - the claim matches the record: this writer owns the group now. Allow.
	VerdictCurrent Verdict = "current"

	// VerdictStale - an older generation. The loser of a handoff: a writer that was the owner
	// before a bump and has not noticed. Refuse, terminally. This is the case the whole
	// mechanism exists for, and the one a rolling deploy produces.
	VerdictStale Verdict = "stale"

	// VerdictAhead - a generation strictly newer than anything on record. Not treated as
	// proof of ownership, exactly as `verifyPresentedLease` refuses `ahead`: a writer cannot
	// promote itself by presenting a bigger number, or the mechanism would be advisory. In
	// practice it means a service was configured for a cutover that has not been performed,
	// so it is retryable once the bump lands rather than a permanent defect.
	VerdictAhead Verdict = "ahead"

	// VerdictForeign - the right generation, the wrong service. Two writers believe they hold
	// one generation, which is the duplicate-writer signature this design exists to make
	// impossible; it should never occur, and if it does the correct response is to refuse and
	// alarm, not to pick a winner.
	VerdictForeign Verdict = "foreign"
)

// OK reports whether the verdict permits the write. Exactly one verdict does.
func (v Verdict) OK() bool { return v == VerdictCurrent }

// Decide compares a claim against the record. Pure, total, and the only place the ordering
// rules live.
//
// Order matters: generation is compared before holder, so a stale writer is reported as
// `stale` rather than `foreign` even when the holder also differs -- which it usually will,
// since a handoff changes both. Reporting that as `foreign` would send an operator hunting a
// duplicate-writer incident during a routine cutover.
func Decide(current State, claim Claim) Verdict {
	switch {
	case claim.Generation < current.Generation:
		return VerdictStale
	case claim.Generation > current.Generation:
		return VerdictAhead
	case claim.Holder != current.Holder:
		return VerdictForeign
	default:
		return VerdictCurrent
	}
}

// Refusal is the error a refused write fails with. Carries the verdict and both sides of the
// comparison so a failed cutover is diagnosable from one log line.
type Refusal struct {
	Group   TableGroup
	Verdict Verdict
	// Claimed is what the writer presented; Current is what the database held.
	Claimed Claim
	Current State
}

func (r *Refusal) Error() string {
	return fmt.Sprintf(
		"writer generation refused for table group %q: %s (claimed generation %d as %q, "+
			"database holds generation %d held by %q)",
		r.Group, r.Verdict, r.Claimed.Generation, r.Claimed.Holder, r.Current.Generation, r.Current.Holder)
}

// Retryable reports whether the refusal might succeed later without a code or config change.
//
// Only `ahead` is: the cutover bump has not happened yet, and will. `stale` and `foreign` mean
// this process must not write to this group at all, so retrying is how a stale writer turns a
// clean refusal into a hot loop against the database.
func (r *Refusal) Retryable() bool { return r.Verdict == VerdictAhead }
