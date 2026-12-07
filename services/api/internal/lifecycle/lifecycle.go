// Package lifecycle is the durable lifecycle outbox: one mechanism serving two problems that
// turn out to need the same thing.
//
// # Problem 1 -- revocation (§4.3)
//
// An earlier draft published `role.changed` on Redis pub/sub and had the relay "force
// re-auth". That revokes nothing: the client re-authenticates with the *same unexpired token
// carrying the same stale claims*, and it verifies correctly. Pub/sub is also not durable, so
// a relay that was restarting when the message went out misses the revocation permanently.
//
// The mechanism that does work is a durable per-principal **authorization epoch** (`aze`),
// incremented in the same transaction as the change, published to an ordered replayable
// stream, with the relay keeping a floor it can reconstruct from that stream.
//
// # Problem 2 -- tombstones (§10.1.2)
//
// Nineteen objects cross the ownership line, and five of them carry **no foreign key at all**:
// `KeyGrant.machineId`, `KeyGrant.granteeUserId`, `KeyGrant.granteeDeviceId`,
// `SessionArchive.ownerUserId`, `SessionArchive.machineId`. Once `cadre-api` owns
// `User`/`Device`/`Machine` it can hard-delete a row those still reference and Postgres will
// not object -- leaving an archive key wrapped to a device that no longer exists, which is
// unreadable ciphertext with no error at the moment it is caused. Deletion has to become
// tombstone-then-reap, and the service that owns the dependents has to be told.
//
// Both want a durable, ordered, replayable record of authorization-affecting events written
// atomically with the state change. That is this package.
//
// # Delivery is at-least-once, never exactly-once
//
// Stated here because a consumer that assumes exactly-once is the next bug in this system, and
// the assumption is invisible until a crash makes it expensive:
//
//   - A consumer commits its own work and its cursor as two facts. Whichever order it writes
//     them in, a crash between them either **redelivers** events (cursor written last, work
//     first) or **loses** them (cursor first). Only the first is recoverable, so cursor-last is
//     the required order, and redelivery is therefore normal operation rather than an
//     anomaly.
//
//   - So every consumer action must be idempotent. For §4.3's floor that is free: the floor is
//     a *maximum*, and taking the max of a value twice is the same as taking it once. For a
//     tombstone reaper it means "delete the dependents of X" must succeed when they are
//     already gone.
//
//   - Ordering is a total order over settled events (see Position), **not** a causal or
//     commit-time order. Two transactions may be delivered in either relative order, and a
//     **row lock does not fix that** -- an earlier draft of this comment claimed it did, and
//     review was right to reject it. `pg_current_xact_id()` returns the id the transaction was
//     assigned at its *first write of anything*, so a transaction that took a low id writing an
//     unrelated row, then blocked on a row lock, then committed last, still lands **earlier** in
//     the stream than the transaction it waited for. Serialising two writers changes their
//     commit order and leaves their positions alone.
//
//     Concretely: `resource.reaped` can be delivered before the `resource.tombstoned` it
//     completes, if the reaping transaction had already acquired an id before the tombstone
//     committed. Nothing in this package can prevent that, so instead every event is made
//     **individually actionable**, and the one pair with a real dependency carries its own link:
//     a `resource.reaped` event's Detail.AnnouncedSeq names the announcement it completes, so a
//     consumer that meets them out of order can tell, rather than having to infer it from
//     arrival order. A consumer needing the authoritative current state of a resource reads it
//     -- Store.TombstoneOf -- rather than reconstructing it from the order events arrived in.
//
// # A cursor belongs to one database cluster
//
// Position.CommitID is a PostgreSQL transaction id, which is cluster history rather than data
// this system controls. Two consequences a consumer implementer must know:
//
//   - **A logical restore (pg_dump/pg_restore) invalidates every stored cursor.** The restored
//     rows keep their original commit ids while the new cluster's transaction counter starts
//     over low, so old rows sit far above the new watermark and new events are written *below*
//     an existing cursor. Restoring logically therefore requires resetting every consumer
//     cursor to Start. A consumer that does not is **refused rather than silently starved**:
//     Store.Read compares an empty batch's cursor against the watermark and fails with a
//     *CursorAheadError naming both. Before that check the case presented as a stream that was
//     idle forever, which is indistinguishable from a healthy system with nothing happening.
//   - **The floor survives that anyway**, which is why this is recoverable rather than a data
//     loss. `authorization_epoch` is ordinary data: it restores intact, and Store.CurrentEpoch
//     reads a principal's epoch without consulting the stream at all. So the rebuild after a
//     restore is "reset the cursors, re-read the epochs", not "hope the stream was complete".
//
// A physical replica promoted normally continues the same transaction id sequence and needs no
// special handling; only a divergent timeline (a promotion behind the cursor's position) would,
// and that already implies acknowledged writes were lost.
//
// # Retention is deliberately absent
//
// Nothing here deletes an outbox row, and that is a decision rather than an omission. §4.3
// point 2 requires the relay's floor to be "reconstructable from the stream", so pruning the
// stream destroys the ability to rebuild a floor after a consumer loses its state -- and a
// consumer that then restarts from a truncated beginning would silently adopt too low a floor,
// which is a revocation quietly undone. Two things make the growth tolerable in the meantime:
// the table only takes a row per authorization-affecting change (not per request), and a
// tombstone's `announced_seq` foreign key pins its announcement, so any future retention policy
// is structurally prevented from pruning an announcement whose reap has not happened. A real
// policy needs a compaction that preserves per-principal maxima, and belongs with the consumer
// half in spec 6, not here.
//
// # Shape
//
// The decisions are pure, total functions in this file with no
// database, no clock and no I/O, so they are exhaustively table-testable; store.go and
// tombstone.go hold only the transactions. When the Go relay arrives (spec 6) the consumer
// half can share these types rather than restating the vocabulary and drifting from it.
package lifecycle

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// EventType is what happened. Three values, covering §4.3's revocation and §10.1.2's
// two-step deletion.
type EventType string

const (
	// EventEpochBumped -- a principal's `aze` increased, so every token carrying a lower one
	// must now be refused. The event carries the new epoch; a consumer's floor is the maximum
	// it has seen, which is what makes redelivery harmless.
	EventEpochBumped EventType = "authorization.epoch.bumped"

	// EventResourceTombstoned -- an identity row is marked deleted and must not be treated as
	// live, but has **not** been hard-deleted. The consumer's job is to reap its dependents
	// and then confirm; until it does, the row stays.
	EventResourceTombstoned EventType = "resource.tombstoned"

	// EventResourceReaped -- the hard delete happened. Emitted after every required confirmer
	// has confirmed, so a consumer seeing this can drop any remaining local state without
	// worrying that it still owns dependents.
	EventResourceReaped EventType = "resource.reaped"
)

// Kind is what a subject is. Principals (user, device, machine) can carry an epoch; the rest
// are resources that can be tombstoned but never authenticate.
type Kind string

const (
	KindUser    Kind = "user"
	KindDevice  Kind = "device"
	KindMachine Kind = "machine"

	KindWorkspace Kind = "workspace"
	// KindWorkspaceProject and KindProjectCheckout are here because of the constraint
	// inventory §3.1: `Session.projectId` and `Session.checkoutId` are `ON DELETE SET NULL`,
	// so deleting one of these **succeeds** and silently nulls columns on a relay-owned table.
	// They need tombstone-then-reap for the opposite reason to the RESTRICT pair -- not "the
	// delete will fail" but "the delete will quietly succeed and corrupt the other side".
	KindWorkspaceProject Kind = "workspace_project"
	KindProjectCheckout  Kind = "project_checkout"
	// KindSessionArchive is used by rung-4 account reset (#996 §4) to honestly tombstone
	// unopenable encrypted archives ("encrypted with a key that no longer exists") while keeping
	// plaintext routing metadata salvageable.
	KindSessionArchive Kind = "session_archive"
)

// IsPrincipal reports whether something with this kind can hold an authorization epoch.
//
// A workspace is not a principal: nothing authenticates as one, so it has no token and no
// floor. Changing a workspace's membership bumps the epoch of the *members*, not of the
// workspace -- which is the distinction that keeps §4.2's resolved claims coherent, since the
// claims are per-user.
func (k Kind) IsPrincipal() bool {
	switch k {
	case KindUser, KindDevice, KindMachine:
		return true
	default:
		return false
	}
}

// knownKinds is the closed vocabulary. A kind outside it is refused at the write path rather
// than stored, because a typo'd kind produces an event no consumer will ever match and a
// revocation that silently does nothing.
var knownKinds = map[Kind]struct{}{
	KindUser: {}, KindDevice: {}, KindMachine: {},
	KindWorkspace: {}, KindWorkspaceProject: {}, KindProjectCheckout: {},
	KindSessionArchive: {},
}

// Reason is why an authorization-affecting change happened.
//
// §4.3: "The epoch covers lifecycle, not just roles. Share revocation, workspace/project
// membership change, machine ownership transfer, machine workspace/project move, machine
// deletion, suspension, and credential rotation all bump it. A machine deleted in `cadre-api`
// while the relay still holds its fence, socket, and archive state is exactly the case a
// role-only signal misses."
//
// Enumerated so that list is a compile-time artifact rather than a paragraph someone has to
// remember. A caller that invents a reason is refused, which is how a new lifecycle cause gets
// noticed here instead of arriving as free text nobody can aggregate.
type Reason string

const (
	ReasonShareRevoked         Reason = "share.revoked"
	ReasonMembershipChanged    Reason = "membership.changed"
	ReasonOwnershipTransferred Reason = "ownership.transferred"
	// ReasonScopeMoved covers a machine or project moving between workspaces or projects.
	ReasonScopeMoved        Reason = "scope.moved"
	ReasonDeleted           Reason = "deleted"
	ReasonSuspended         Reason = "suspended"
	ReasonCredentialRotated Reason = "credential.rotated"
	// ReasonDeviceRevoked is a device revoked by its owner (#869): the device's own epoch is
	// bumped, so every token minted for it falls below the floor.
	ReasonDeviceRevoked Reason = "device.revoked"
	// ReasonDependentsReaped is the reason on the `resource.reaped` event: not a new
	// authorization decision, just the completion of one already announced.
	ReasonDependentsReaped Reason = "dependents.reaped"
	// ReasonRootKeyLost records an archive tombstoned during rung-4 account reset because its
	// encrypting root key no longer exists (#996 §4).
	ReasonRootKeyLost Reason = "root_key_lost"
)

var knownReasons = map[Reason]struct{}{
	ReasonShareRevoked: {}, ReasonMembershipChanged: {}, ReasonOwnershipTransferred: {},
	ReasonScopeMoved: {}, ReasonDeleted: {}, ReasonSuspended: {},
	ReasonCredentialRotated: {}, ReasonDependentsReaped: {}, ReasonDeviceRevoked: {},
	ReasonRootKeyLost: {},
}

// MaxIdentifierLength bounds every id and name written to the outbox.
//
// Ids in this system are cuids (~25 characters). The bound is not about storage -- TEXT is
// unbounded -- it is about a consumer: the outbox is read by a service in another language,
// and an unbounded field is an unbounded allocation on its side. Generous enough that no real
// id approaches it.
const MaxIdentifierLength = 256

// MaxSafeEpoch is the largest epoch this outbox will publish: JavaScript's `Number.MAX_SAFE_INTEGER`.
//
// The epoch is a BIGINT and the consumer is JavaScript, which has no integer type: above this
// value `Number()` rounds, and a floor that rounds *down* is a revocation that stops holding.
// The relay already fails closed on it -- `epochAsNumber` returns NaN for anything outside the
// safe range and `auth.ts` refuses a non-integer floor -- so this bound is the same decision
// taken at the writing end, where it produces a refused bump naming the reason instead of a
// principal whose tokens are all rejected with no explanation.
//
// Unreachable in practice (it is 9e15 authorization-affecting changes to **one** principal) and
// cheap to state, which is the whole argument for stating it.
const MaxSafeEpoch = int64(1)<<53 - 1

// Subject is who or what an event is about.
type Subject struct {
	Kind Kind
	ID   string
}

func (s Subject) String() string { return string(s.Kind) + ":" + s.ID }

// Detail is the small typed payload carried alongside an event.
//
// Typed and narrow on purpose. A free-form map would make the outbox a log, and a log is
// something consumers parse differently over time; these three fields are what a consumer can
// act on without querying tables it does not own. Growth is additive -- both `encoding/json`
// and the relay's parsing drop unknown fields, which is the same property architecture §2.2
// measured and relied on for the wire protocol -- so adding a field here needs no migration
// and no coordinated deploy.
type Detail struct {
	// ActorUserID is the principal that caused the change, for audit. Empty when the change
	// was systemic (an expiry sweep, an admin script).
	ActorUserID string `json:"actorUserId,omitempty"`
	// Message carries an honest human-readable explanation on a tombstone (e.g. an archive
	// tombstoned by rung-4 account reset: "encrypted with a key that no longer exists", #996 §4).
	Message string `json:"message,omitempty"`
	// FromScopeID and ToScopeID carry a move: the workspace or project the subject left and
	// the one it joined. Both empty unless Reason is ReasonScopeMoved or
	// ReasonOwnershipTransferred.
	FromScopeID string `json:"fromScopeId,omitempty"`
	ToScopeID   string `json:"toScopeId,omitempty"`

	// AnnouncedSeq links a `resource.reaped` event back to the `resource.tombstoned` event it
	// completes. Zero on every other event.
	//
	// It exists because stream position cannot express that dependency: as the package doc
	// explains, a reaping transaction that acquired its transaction id early can be delivered
	// *before* the tombstone it completes. A consumer that meets a reap for an announcement it
	// has not processed can therefore detect the inversion from the event itself instead of
	// concluding it missed something.
	//
	// See SeqRef for why it is written as a decimal string rather than a JSON number.
	AnnouncedSeq SeqRef `json:"announcedSeq,omitempty"`
}

// SeqRef is an outbox `seq` carried *inside* a JSON payload, serialised as a decimal string.
//
// A string because the consumer is JavaScript. `seq` is a BIGSERIAL, and `JSON.parse` silently
// rounds a number above 2^53-1 -- so the one field whose entire job is to be compared for
// equality against an announcement would compare unequal to it, and a reap could never be
// correlated with the tombstone it completes. Nothing announces the rounding; the link simply
// stops matching. The relay's consumer already selects `commit_id::text` and `epoch::text` for
// precisely this reason, so this is the same decision applied to the one 64-bit value that
// travels in JSONB rather than in a column.
//
// The threshold is ~9e15 events, which is not a schedule anybody is on. It is done now because
// it is free now: nothing reads `detail` yet, so the encoding costs one type, whereas changing
// it once a consumer parses the field costs a coordinated deploy.
//
// **Decoding accepts both spellings**, which is the part that is not merely tidiness: rows
// written before this change carry a JSON number, an outbox has no delete path by design, and a
// consumer that cannot read an old row is worse than one that reads it as the number it is.
type SeqRef int64

func (s SeqRef) MarshalJSON() ([]byte, error) {
	return []byte(`"` + strconv.FormatInt(int64(s), 10) + `"`), nil
}

func (s *SeqRef) UnmarshalJSON(data []byte) error {
	if string(data) == "null" {
		// The JSON convention: null leaves the field as it was. Reached only from a hand-written
		// row, since this package never writes a null here and omits the field instead.
		return nil
	}
	// Both spellings, deliberately -- see the type doc. The string form is decoded by
	// encoding/json rather than by trimming quote bytes, which an earlier version did: that
	// rejected an escaped spelling like "42" instead of reading it as 42, and a
	// decoder that refuses valid JSON is a consumer that cannot read its own stream.
	var text string
	if err := json.Unmarshal(data, &text); err == nil {
		return s.parse(text, data)
	}
	// Not a string, so it is the older numeric spelling. Decoded as an integer, which rejects a
	// float form ("1e3") rather than truncating it.
	var number int64
	if err := json.Unmarshal(data, &number); err != nil {
		return fmt.Errorf("lifecycle: %s is not a sequence reference: %w", data, err)
	}
	return s.assign(number, data)
}

func (s *SeqRef) parse(text string, raw []byte) error {
	value, err := strconv.ParseInt(text, 10, 64)
	if err != nil {
		return fmt.Errorf("lifecycle: %s is not a sequence reference: %w", raw, err)
	}
	return s.assign(value, raw)
}

// assign refuses a negative reference rather than storing it.
//
// `seq` is a BIGSERIAL starting at 1, so a negative value cannot name any announcement. Reading
// it as-is would hand a consumer a link that silently matches nothing; this package's stance on
// an undecodable detail is already to report rather than drop, because a row shaped like this
// was written by something other than internal/lifecycle and that is worth knowing.
func (s *SeqRef) assign(value int64, raw []byte) error {
	if value < 0 {
		return fmt.Errorf("lifecycle: %s is not a sequence reference: seq starts at 1", raw)
	}
	*s = SeqRef(value)
	return nil
}

// Validate checks Detail's field lengths. Same bound and same reason as Subject's.
func (d Detail) Validate() error {
	for _, f := range []struct {
		name  string
		value string
	}{
		{"actorUserId", d.ActorUserID},
		{"fromScopeId", d.FromScopeID},
		{"toScopeId", d.ToScopeID},
	} {
		if len(f.value) > MaxIdentifierLength {
			return fmt.Errorf("detail.%s is %d bytes; the limit is %d",
				f.name, len(f.value), MaxIdentifierLength)
		}
	}
	return nil
}

// Position is a consumer's durable cursor: where in the stream it has consumed to.
//
// # Why two numbers and not just the sequence
//
// `seq` alone is the classic outbox bug. `BIGSERIAL` hands out numbers when the INSERT runs,
// not when the transaction commits, so a transaction holding seq 5 can commit *after* one
// holding seq 6. A reader doing `WHERE seq > cursor` can read 6 while 5 is still uncommitted,
// record 6 as its position, and never see 5. The event is not late -- it is **lost**, silently,
// and for §4.3 that means a revocation that never takes effect.
//
// CommitID is Postgres's `xid8` transaction id, taken at INSERT time. The reader releases only
// rows whose CommitID is strictly below `pg_snapshot_xmin(pg_current_snapshot())` -- the lowest
// transaction id still running. Below that watermark every transaction has finished, so no new
// row can ever appear there, and the watermark only ever moves forward. Ordering by
// (CommitID, Seq) is therefore a total order that is stable once observed, which is exactly
// what a persistable cursor requires.
//
// # What it is not
//
// Not commit-time order. `pg_current_xact_id()` numbers transactions when they *start writing*,
// so two concurrent transactions are delivered in start order even if they committed the other
// way round. Nothing is skipped -- which is the property that matters -- but a consumer must
// not read the order as causal. See the package doc.
//
// # The zero value is the beginning of the stream
//
// Position{} is before every real event: xid8 counting starts at 3 (0, 1 and 2 are reserved),
// and `seq` at 1. So a fresh consumer starts with the zero value and needs no special case.
type Position struct {
	// CommitID is `pg_current_xact_id()` for the writing transaction, as an unsigned 64-bit
	// value. `xid8`, not `xid`: `xid` is 32 bits and wraps, so `<` on it is circular and
	// meaningless as a watermark.
	CommitID uint64
	// Seq is the BIGSERIAL, unique across the whole outbox and used to order events written by
	// one transaction.
	Seq int64
}

// Start is the position a consumer that has never run should begin from.
var Start = Position{}

// Before reports whether p is strictly earlier in the stream than q.
func (p Position) Before(q Position) bool {
	if p.CommitID != q.CommitID {
		return p.CommitID < q.CommitID
	}
	return p.Seq < q.Seq
}

// String renders a position for durable storage, as `<commitID>:<seq>`.
//
// Text rather than two columns so a consumer can persist a cursor as one opaque value and
// cannot get halfway through updating it. ParsePosition is the inverse and is total over what
// String produces.
func (p Position) String() string {
	return strconv.FormatUint(p.CommitID, 10) + ":" + strconv.FormatInt(p.Seq, 10)
}

// ParsePosition reads back what String wrote.
//
// Fails closed on anything malformed rather than returning Start: silently restarting a
// consumer from the beginning of the stream is a redelivery storm, and silently returning the
// zero value is how a corrupted cursor becomes an outage nobody can explain.
func ParsePosition(s string) (Position, error) {
	commit, seq, found := strings.Cut(s, ":")
	if !found {
		return Position{}, fmt.Errorf("lifecycle: %q is not a position; want <commitId>:<seq>", s)
	}
	commitID, err := strconv.ParseUint(commit, 10, 64)
	if err != nil {
		return Position{}, fmt.Errorf("lifecycle: position %q has an unreadable commit id: %w", s, err)
	}
	seqValue, err := strconv.ParseInt(seq, 10, 64)
	if err != nil {
		return Position{}, fmt.Errorf("lifecycle: position %q has an unreadable sequence: %w", s, err)
	}
	if seqValue < 0 {
		return Position{}, fmt.Errorf("lifecycle: position %q has a negative sequence", s)
	}
	return Position{CommitID: commitID, Seq: seqValue}, nil
}

// Event is one record from the outbox.
type Event struct {
	// Position is where this event sits in the stream. A consumer stores this *after*
	// committing whatever it did with the event -- see the package doc on at-least-once.
	Position Position

	Type    EventType
	Subject Subject
	Reason  Reason

	// Epoch is the value the principal's `aze` reached, and is meaningful only for
	// EventEpochBumped; it is 0 on the tombstone events. A consumer's floor for a principal is
	// max(floor, Epoch), which is why redelivering this event changes nothing.
	Epoch int64

	Detail Detail

	// RecordedAt is the writing transaction's `now()`, i.e. its *start* time. Useful for
	// operator diagnostics and useless for ordering -- two transactions can carry timestamps
	// in the opposite order to their positions. Order by Position, always.
	RecordedAt time.Time
}

// appendSpec is one event on its way into the outbox. Unexported along with the write path
// that consumes it -- see Store.appendEvent for why the raw form is not part of the API.
type appendSpec struct {
	Type    EventType
	Subject Subject
	Reason  Reason
	// Epoch must be > 0 for EventEpochBumped and 0 for the others.
	Epoch  int64
	Detail Detail
}

// validateAppend is the pure gate on everything entering the outbox.
//
// Everything it rejects is something that would otherwise become a durable, replicated,
// permanently wrong row in a stream another service consumes. An outbox has no delete path by
// design -- a consumer that already read a bad event cannot un-read it -- so the only place to
// catch a malformed event is before the INSERT.
func validateAppend(a appendSpec) error {
	switch a.Type {
	case EventEpochBumped:
		if !a.Subject.Kind.IsPrincipal() {
			return fmt.Errorf(
				"lifecycle: %s needs a principal subject (user, device or machine); %q cannot hold an epoch",
				a.Type, a.Subject.Kind)
		}
		if a.Epoch <= 0 {
			return fmt.Errorf("lifecycle: %s needs a positive epoch, got %d", a.Type, a.Epoch)
		}
		if a.Epoch > MaxSafeEpoch {
			return fmt.Errorf("lifecycle: %s carries epoch %d, above the %d a JavaScript consumer "+
				"can hold exactly; publishing it would give the relay a floor that rounds",
				a.Type, a.Epoch, MaxSafeEpoch)
		}
	case EventResourceTombstoned, EventResourceReaped:
		if a.Epoch != 0 {
			return fmt.Errorf("lifecycle: %s carries no epoch, got %d", a.Type, a.Epoch)
		}
	default:
		return fmt.Errorf("lifecycle: %q is not a known event type", a.Type)
	}

	if _, ok := knownKinds[a.Subject.Kind]; !ok {
		return fmt.Errorf("lifecycle: %q is not a known subject kind", a.Subject.Kind)
	}
	if a.Subject.ID == "" {
		return fmt.Errorf("lifecycle: a %s event needs a subject id", a.Type)
	}
	if len(a.Subject.ID) > MaxIdentifierLength {
		return fmt.Errorf("lifecycle: subject id is %d bytes; the limit is %d",
			len(a.Subject.ID), MaxIdentifierLength)
	}
	if _, ok := knownReasons[a.Reason]; !ok {
		return fmt.Errorf("lifecycle: %q is not a known reason", a.Reason)
	}
	return a.Detail.Validate()
}

// ---------------------------------------------------------------------------------------
// Reap admissibility -- the pure half of tombstone-then-reap
// ---------------------------------------------------------------------------------------

// TombstoneState is the registry row, as DecideReap needs to see it.
type TombstoneState struct {
	// Exists is false when nothing has been tombstoned under this (kind, id).
	Exists bool
	// Announced is the position of the `resource.tombstoned` event. Confirmations must name
	// it, so a confirmation for a superseded announcement is not counted.
	Announced Position
	// Reaped is true once the hard delete has already happened.
	Reaped bool
}

// Confirmation is one consumer's durable statement that it has finished reaping dependents.
type Confirmation struct {
	Confirmer string
	// AnnouncedSeq is the announcement the confirmer acted on. A mismatch means it confirmed
	// an older tombstone, and its work says nothing about this one.
	AnnouncedSeq int64
}

// ReapVerdict is the four-valued outcome of asking whether a hard delete may proceed.
//
// Four values rather than a boolean: "refused"
// collapses operationally distinct situations, and an operator looking at a stuck deletion
// needs to know whether the resource was never tombstoned, was already reaped, or is waiting
// on a named consumer.
type ReapVerdict string

const (
	// ReapAllowed -- every required confirmer has confirmed this announcement. Proceed.
	ReapAllowed ReapVerdict = "allowed"

	// ReapNotTombstoned -- no tombstone exists. Refused, because this is the unsafe path the
	// design exists to make hard: a hard delete that skipped the announcement leaves the
	// consumer with dependents it was never told to reap.
	ReapNotTombstoned ReapVerdict = "not-tombstoned"

	// ReapAlreadyReaped -- the hard delete already happened. Refused so a duplicate reap is a
	// visible error rather than a second `resource.reaped` event for a resource that no longer
	// exists.
	ReapAlreadyReaped ReapVerdict = "already-reaped"

	// ReapUnconfirmed -- at least one required confirmer has not confirmed *this* announcement.
	// The refusal names them. Retryable: it becomes ReapAllowed with no code change once the
	// consumer catches up.
	ReapUnconfirmed ReapVerdict = "unconfirmed"

	// ReapDeletionUnproven -- the caller's own `DELETE` did not affect exactly the one row the
	// subject names.
	//
	// `resource.reaped` asserts that the hard delete happened, and this package cannot perform
	// it: the identity rows are in `public`, which `cadre-api` must not write. So the assertion
	// used to be unverified -- a caller that forgot the `DELETE`, or whose `WHERE` matched
	// nothing (a typo'd id, a row another writer had already removed, an id that never existed),
	// committed a `resource.reaped` for a resource that is still live, and a consumer acting on
	// it drops the dependents of a principal that is still authenticating. Nothing afterwards
	// can detect that.
	//
	// Since the deletion cannot move inside this package, the count moves in instead: the caller
	// reports what its statement affected and the gate refuses anything but one. Refused rather
	// than warned, and not retryable -- a statement that affected no rows will affect none on a
	// retry.
	ReapDeletionUnproven ReapVerdict = "deletion-unproven"

	// ReapNoConfirmersRequired -- the caller asked to reap with an empty required set.
	//
	// Refused rather than allowed, which is the fail-closed choice and worth stating: "nobody
	// has to confirm" reads as "this is safe" and means "we did not check". Given §10.1.2's
	// five unenforced references, an unchecked hard delete is precisely the operation that
	// destroys an archive key with no error. A deployment with genuinely no consumers has to
	// say so somewhere other than by leaving a slice empty.
	ReapNoConfirmersRequired ReapVerdict = "no-confirmers-required"
)

// OK reports whether the verdict permits the hard delete. Exactly one verdict does.
func (v ReapVerdict) OK() bool { return v == ReapAllowed }

// Deletion is the caller's report of the hard delete it performed, in the same transaction.
//
// The count is **unexported**, so outside this package a Deletion can only come from
// DeletedRows and therefore only from a `sql.Result` the database actually returned. That is as
// far as a type can go here: `Deletion{Rows: 1}` was constructible by anyone until the field
// was hidden, which made the whole contract a comment.
//
// What it still cannot prove, stated plainly rather than left to be discovered: that the row
// deleted was *this* subject's. A caller can hand over the result of a statement that deleted
// something else, and this package cannot check, because checking means reading `public` --
// which it must not do. The gate went from "assumes a delete happened" to "requires the caller
// to have measured one", and the remaining gap closes only when this service owns the identity
// tables and performs the deletion itself.
type Deletion struct {
	// rows is what the caller's `DELETE` reported through sql.Result.RowsAffected. Exactly one
	// is admissible: the subject names one resource, so zero means the delete did not happen and
	// more than one means it took something the announcement never named.
	rows int64
}

// Rows is what the caller's DELETE affected, for logging and for a caller that wants to branch
// before calling Reap.
func (d Deletion) Rows() int64 { return d.rows }

// DeletedRows reads a `DELETE`'s affected-row count for Reap.
//
//	result, err := tx.ExecContext(ctx, `DELETE FROM public."Device" WHERE id = $1`, subject.ID)
//	deleted, err := lifecycle.DeletedRows(result)
//	appended, err := store.Reap(ctx, tx, subject, required, deleted)
//
// The error is reported rather than folded into a zero count: a driver that cannot report
// affected rows (pgx can) would otherwise make every reap look like a delete that did nothing,
// which is a confusing way to discover a driver limitation.
func DeletedRows(result sql.Result) (Deletion, error) {
	if result == nil {
		return Deletion{}, errors.New("lifecycle: DeletedRows needs the result of the caller's DELETE")
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return Deletion{}, fmt.Errorf("lifecycle: cannot read how many rows the delete affected: %w", err)
	}
	return Deletion{rows: affected}, nil
}

// DecideReap answers whether a hard delete may proceed, and if not, why and who is missing.
//
// Pure, total, and the only place the admissibility rules live. Order of the checks is
// deliberate: existence, then already-reaped, then the empty required set, then the deletion the
// caller reports, then the missing confirmers.
//
// Two of those placements carry an argument. Existence and already-reaped come before the
// deletion check because a caller reaping something already reaped will report zero rows
// deleted, and "already-reaped" is the diagnosis while "deletion-unproven" is a symptom of it.
// The deletion check comes before the confirmers because a delete that affected nothing is a
// fact about this caller's own statement, whereas an unconfirmed reap points at another service:
// reporting "waiting on cadre-relay" for a caller whose `WHERE` matched no rows sends an
// operator to the wrong system entirely.
//
// The returned slice names the required confirmers that have not confirmed **this**
// announcement -- a confirmation carrying a different AnnouncedSeq does not count, because it
// describes work done for a superseded tombstone. It is sorted so the message is stable
// between calls.
func DecideReap(state TombstoneState, required []string, confirmations []Confirmation, deleted Deletion) (ReapVerdict, []string) {
	if !state.Exists {
		return ReapNotTombstoned, nil
	}
	if state.Reaped {
		return ReapAlreadyReaped, nil
	}
	if len(required) == 0 {
		return ReapNoConfirmersRequired, nil
	}
	if deleted.rows != 1 {
		return ReapDeletionUnproven, nil
	}

	confirmed := make(map[string]struct{}, len(confirmations))
	for _, c := range confirmations {
		if c.AnnouncedSeq == state.Announced.Seq {
			confirmed[c.Confirmer] = struct{}{}
		}
	}

	var missing []string
	seen := make(map[string]struct{}, len(required))
	for _, name := range required {
		if _, duplicate := seen[name]; duplicate {
			continue
		}
		seen[name] = struct{}{}
		if _, ok := confirmed[name]; !ok {
			missing = append(missing, name)
		}
	}
	if len(missing) > 0 {
		sortStrings(missing)
		return ReapUnconfirmed, missing
	}
	return ReapAllowed, nil
}

// sortStrings is an insertion sort over the required-confirmer names.
//
// Hand-rolled rather than `sort.Strings` only because this list is a handful of service names
// and the package otherwise imports nothing beyond the standard formatting helpers; it is not
// a performance claim.
func sortStrings(values []string) {
	for i := 1; i < len(values); i++ {
		for j := i; j > 0 && values[j] < values[j-1]; j-- {
			values[j], values[j-1] = values[j-1], values[j]
		}
	}
}

// ReapRefusal is the error a refused hard delete fails with.
//
// Carries the verdict and the missing confirmers so a stuck deletion is diagnosable from one
// log line.
type ReapRefusal struct {
	Subject Subject
	Verdict ReapVerdict
	// Missing is populated only for ReapUnconfirmed.
	Missing []string
	// Deleted is what the caller reported its DELETE affected. Carried on every refusal rather
	// than only on ReapDeletionUnproven, because "the delete affected 0 rows" is also the first
	// thing worth knowing about a reap refused for any other reason.
	Deleted Deletion
}

func (r *ReapRefusal) Error() string {
	base := fmt.Sprintf("lifecycle: refusing to hard-delete %s: %s", r.Subject, r.Verdict)
	switch {
	case r.Verdict == ReapDeletionUnproven:
		return fmt.Sprintf("%s (the caller's DELETE affected %d rows; exactly 1 is required, "+
			"since `resource.reaped` tells every consumer the row is gone)", base, r.Deleted.rows)
	case len(r.Missing) > 0:
		return base + " (waiting on " + strings.Join(r.Missing, ", ") + ")"
	}
	return base
}

// Retryable reports whether the refusal might succeed later with no code or operator change.
//
// Only ReapUnconfirmed is: the consumer is behind and will catch up. The other four describe a
// caller doing something wrong -- including ReapDeletionUnproven, since a statement that
// affected no rows will affect none on a retry -- and retrying them turns a clean refusal into a
// hot loop.
func (r *ReapRefusal) Retryable() bool { return r.Verdict == ReapUnconfirmed }
