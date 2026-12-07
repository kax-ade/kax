package relay

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
)

// PostgresRegistryStore is the write side: `public."Session"` and `public."MachineFence"`, and
// nothing else in this service writes anything at all.
//
// # Why this is a separate type from PostgresStore
//
// dbhandles.go has the argument in full. The short version is that the two run on pools with
// different privileges, so which one a query lands on has to be a fact about the *type*, not about
// which field a method happened to reach for.
//
// # Quoted identifiers, `public` written out
//
// Same rule as PostgresStore, and here it is doubly load-bearing: the Writer pool's `search_path`
// is `cadre-api`'s own schema and deliberately does not contain `public`, so an unqualified
// `"Session"` would not resolve at all.
type PostgresRegistryStore struct {
	writer RegistryWriter
}

func newPostgresRegistryStore(writer RegistryWriter) *PostgresRegistryStore {
	return &PostgresRegistryStore{writer: writer}
}

func (s *PostgresRegistryStore) WithMachineWorkspace(ctx context.Context, machineID, workspaceID string, enqueue func()) error {
	// Once the row is locked, hold it through enqueue even if the query deadline fires.
	txCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	defer cancel()
	stop := context.AfterFunc(ctx, cancel)
	defer stop()
	tx, err := s.writer.begin(txCtx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var match int
	err = tx.QueryRowContext(ctx, `SELECT 1 FROM public."Machine"
	    WHERE "id" = $1 AND "workspaceId" = $2 FOR SHARE`, machineID, workspaceID).Scan(&match)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if !stop() {
		return ctx.Err()
	}
	enqueue()
	return nil
}

// UpsertSession writes one session row, refusing to move one that belongs to another machine.
//
// # The rule, for whoever refactors this next
//
// **A session id's owner is fixed for as long as the row exists. A reparent is refused, never
// applied.** This is not an upsert with an extra condition that could be simplified away; the
// condition is the only thing standing between an enrolled machine and another machine's audience.
// Issue #101 is the same defect in the retired TypeScript relay, where it was accepted as a live
// risk *because* this line exists -- so the guarantee is this statement's, not the handler's. Two
// ways to lose it:
//
//   - dropping the WHERE, so the DO UPDATE reparents. The sequential
//     `TestTheRegistryStoreRefusesToReparentASession` catches this one.
//   - lifting the check into Go as "read the owner, then upsert", which is a read-then-write race:
//     two machines both read "no such session" and both write. That **passes** the sequential test,
//     and is caught only by `TestOnlyOneMachineWinsARaceForASessionID` -- which is the reason that
//     test exists, measured rather than assumed (10 runs of each, red on the refactor and green on
//     this statement).
//
// **Both need DATABASE_URL**; run them before believing a change here, because `go test ./...`
// skips them in silence.
//
// # "For as long as the row exists" is the whole claim, and it is not weaker than it sounds
//
// A deleted session id is claimable again -- including by a different machine, and including by an
// INSERT that was already waiting on the row when the DELETE committed, which Postgres retries as a
// plain insert. That is not a hole, because RemoveSession is scoped by machine id too: only the
// owner can free its own id. Once it has, the id names nothing, and a machine creating a session
// under it is doing what any machine may do with any unused id.
//
// # The WHERE on the conflict arm is an authorization check
//
// `sessionId` comes from the daemon, so any enrolled machine can name any session id it likes. The
// caller checks that the payload's `machineId` is the uplink's own -- and a thief simply declares
// itself the owner, which passes. Without the condition below the `DO UPDATE` then rewrites the
// victim's row to point at the thief's machine, and `session.join` authorizes against the *new*
// machine: everyone who can see the thief's machine can now attach to the victim's session, and the
// people who could see it before cannot.
//
// A refused conflict updates nothing and returns no row, which is why this reports a bool: the
// caller must not announce a `registry.session.upsert` for a write that did not happen.
//
// # What is not in the column list
//
// `projectId` and `checkoutId`, on either branch. They are nullable foreign keys set by REST routes
// this service does not serve, and naming them in the UPDATE would clear a session's project every
// time its daemon reported a state change -- the uplink message has no project in it, so the only
// value this code could write is NULL.
func (s *PostgresRegistryStore) UpsertSession(ctx context.Context, session RegistrySession) (bool, error) {
	result, err := s.writer.exec(ctx,
		`INSERT INTO public."Session" ("id", "machineId", "state", "status", "encryptedMeta", "updatedAt")
		 VALUES ($1, $2, $3, $4, $5, $6)
		 ON CONFLICT ("id") DO UPDATE SET
		   "state" = EXCLUDED."state",
		   "status" = EXCLUDED."status",
		   "encryptedMeta" = EXCLUDED."encryptedMeta",
		   "updatedAt" = EXCLUDED."updatedAt"
		 WHERE public."Session"."machineId" = EXCLUDED."machineId"`,
		session.SessionID, session.MachineID, session.State, session.Status,
		session.EncryptedMeta, session.parsedUpdatedAt(),
	)
	if err != nil {
		return false, fmt.Errorf("relay: writing session %q: %w", session.SessionID, err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("relay: writing session %q: %w", session.SessionID, err)
	}
	return affected > 0, nil
}

// RemoveSession deletes one of this machine's session rows, and reports whether there was one.
//
// The machine id is in the statement, not only in the caller's earlier ownership check: those are
// two round trips, and a row that changed owner in between would otherwise be deleted by its former
// machine.
func (s *PostgresRegistryStore) RemoveSession(ctx context.Context, sessionID, machineID string) (bool, error) {
	result, err := s.writer.exec(ctx,
		`DELETE FROM public."Session" WHERE "id" = $1 AND "machineId" = $2`, sessionID, machineID)
	if err != nil {
		return false, fmt.Errorf("relay: removing session %q: %w", sessionID, err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("relay: removing session %q: %w", sessionID, err)
	}
	return affected > 0, nil
}

// CountRunningSessions counts a machine's recently updated running sessions other than `except`.
// An index scan on `Session_machineId_idx`.
func (s *PostgresRegistryStore) CountRunningSessions(ctx context.Context, machineID, except string, since time.Time) (int, error) {
	rows, err := s.writer.query(ctx,
		`SELECT count(*) FROM public."Session"
		  WHERE "machineId" = $1 AND "status" = $2 AND "id" <> $3 AND "updatedAt" >= $4`,
		machineID, SessionStatusRunning, except, since.UTC())
	if err != nil {
		return 0, fmt.Errorf("relay: counting machine %q's running sessions: %w", machineID, err)
	}
	defer func() { _ = rows.Close() }()
	var count int
	if rows.Next() {
		if err := rows.Scan(&count); err != nil {
			return 0, fmt.Errorf("relay: counting machine %q's running sessions: %w", machineID, err)
		}
	}
	return count, rows.Err()
}

// SessionExists reports whether a session row with this id exists, on any machine.
func (s *PostgresRegistryStore) SessionExists(ctx context.Context, sessionID string) (bool, error) {
	rows, err := s.writer.query(ctx, `SELECT EXISTS (SELECT 1 FROM public."Session" WHERE "id" = $1)`, sessionID)
	if err != nil {
		return false, fmt.Errorf("relay: reading whether session %q exists: %w", sessionID, err)
	}
	defer func() { _ = rows.Close() }()
	var exists bool
	if rows.Next() {
		if err := rows.Scan(&exists); err != nil {
			return false, fmt.Errorf("relay: reading whether session %q exists: %w", sessionID, err)
		}
	}
	return exists, rows.Err()
}

// ListSessions reads a machine's sessions, oldest update first.
func (s *PostgresRegistryStore) ListSessions(ctx context.Context, machineID string) ([]RegistrySession, error) {
	rows, err := s.writer.query(ctx,
		`SELECT "id", "machineId", "state", "status", "encryptedMeta", "updatedAt"
		   FROM public."Session" WHERE "machineId" = $1 ORDER BY "updatedAt" ASC`,
		machineID,
	)
	if err != nil {
		return nil, fmt.Errorf("relay: listing the sessions of machine %q: %w", machineID, err)
	}
	defer func() { _ = rows.Close() }()

	sessions := []RegistrySession{}
	for rows.Next() {
		var session RegistrySession
		var updatedAt time.Time
		if err := rows.Scan(&session.SessionID, &session.MachineID, &session.State,
			&session.Status, &session.EncryptedMeta, &updatedAt); err != nil {
			return nil, fmt.Errorf("relay: listing the sessions of machine %q: %w", machineID, err)
		}
		session.UpdatedAt = updatedAt.UTC().Format("2006-01-02T15:04:05.000Z07:00")
		sessions = append(sessions, session)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("relay: listing the sessions of machine %q: %w", machineID, err)
	}
	return sessions, nil
}

// fenceColumns is the row shape every read below scans, written once so the three call sites
// cannot disagree about the order.
const fenceColumns = `"fenceEpoch", "fenceWriterId", "fenceClaimedAt", "fenceConflictCount", "fenceConflictAt"`

// ClaimMachineFence is F1's compare-and-set.
//
// # Serializable, and why that word is the whole of the correctness
//
// Two hosts racing their claims must not both read the old mark and both conclude they took the
// lease. That is not a rare interleaving to guard against defensively -- it is the *expected* shape
// of the event this code exists for, because a state dir copied onto a second host produces two
// daemons that start at the same time, present the same epoch, and reconnect together after a
// network blip.
//
// Under READ COMMITTED all four of four racing writers read the pre-claim row, all four decide
// `claimed`, and all four write: the row lock serialises the *writes* and does nothing about the
// decisions that were already made. Every one of them is then told it holds the lease, which is
// precisely the duplicate-writer state the fence exists to prevent. Under SERIALIZABLE the losers
// are refused by Postgres with SQLSTATE 40001 and the caller sees an error rather than a false
// `claimed`.
//
// `registry_fence_test.go`'s race is the proof, and it is written so that weakening this line makes
// it report four winners rather than one.
//
// # No retry on 40001, deliberately
//
// A serialization failure here means another uplink for this machine id committed a claim in the
// same instant. Retrying would re-decide against the *new* mark and usually answer `fenced`, which
// is the correct verdict -- but arriving at it a round trip later, on a connection whose daemon has
// already been told nothing. The caller drops the hello and logs; the daemon's reconnect presents
// the claim again. That is the same at-least-once posture the revocation watcher takes, and it
// keeps this function a single transaction with a single outcome.
//
// # The transaction spans two tables
//
// It reads `Machine` (identity, to tell "no such machine" from "no lease yet") and reads-then-writes
// `MachineFence` in the same snapshot. The identity read is a SELECT on the *writer* pool, which is
// the one place this file touches an identity table -- it is a read, it is inside the transaction
// that needs it, and the alternative (asking PostgresStore on the read-only pool) would put the
// existence check outside the serializable unit and reintroduce the check-then-act this whole
// function is about.
func (s *PostgresRegistryStore) ClaimMachineFence(ctx context.Context, input FenceClaimInput) (*FenceClaimResult, error) {
	tx, err := s.writer.begin(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable})
	if err != nil {
		return nil, fmt.Errorf("relay: claiming the fence of machine %q: %w", input.MachineID, err)
	}
	defer func() { _ = tx.Rollback() }()

	exists, err := machineExists(ctx, tx, input.MachineID)
	if err != nil {
		return nil, fmt.Errorf("relay: claiming the fence of machine %q: %w", input.MachineID, err)
	}
	if !exists {
		return nil, nil
	}

	current, err := readFence(ctx, tx, input.MachineID)
	if err != nil {
		return nil, fmt.Errorf("relay: claiming the fence of machine %q: %w", input.MachineID, err)
	}

	outcome := DecideFenceClaim(current.state(), FenceClaim{FenceEpoch: input.FenceEpoch, WriterID: input.WriterID})

	var updated MachineFence
	if outcome == FenceFenced {
		// The refusal is the operator's evidence, so it is recorded even though nothing about the
		// lease changes. The insert arm is unreachable in practice -- an unclaimed fence never
		// decides `fenced` -- and is written out so the statement is correct rather than merely
		// unexercised.
		updated, err = bumpFenceConflict(ctx, tx, input.MachineID, input.Now)
		if err != nil {
			return nil, fmt.Errorf("relay: claiming the fence of machine %q: %w", input.MachineID, err)
		}
		if err := tx.Commit(); err != nil {
			return nil, fmt.Errorf("relay: claiming the fence of machine %q: %w", input.MachineID, err)
		}
		return &FenceClaimResult{Outcome: outcome, Fence: updated}, nil
	}

	var superseded *string
	if outcome == FenceClaimed && current.WriterID != nil && *current.WriterID != input.WriterID {
		superseded = current.WriterID
	}
	updated, err = writeFenceClaim(ctx, tx, input)
	if err != nil {
		return nil, fmt.Errorf("relay: claiming the fence of machine %q: %w", input.MachineID, err)
	}
	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("relay: claiming the fence of machine %q: %w", input.MachineID, err)
	}
	return &FenceClaimResult{Outcome: outcome, Fence: updated, SupersededWriterID: superseded}, nil
}

// RecordMachineFenceConflict increments the conflict counter without touching the lease.
//
// A single upsert, so the increment is atomic against a concurrent refusal. A machine that has
// never claimed still records the conflict: the refusal is the operator's evidence, and losing it
// because no daemon ever reached the uplink is precisely the case worth seeing. A machine id with
// no identity row answers nil -- the insert would violate the foreign key, and "no such machine" is
// not an error here for the same reason it is not one in ClaimMachineFence.
func (s *PostgresRegistryStore) RecordMachineFenceConflict(ctx context.Context, machineID string, now time.Time) (*MachineFence, error) {
	tx, err := s.writer.begin(ctx, nil)
	if err != nil {
		return nil, fmt.Errorf("relay: recording a fence conflict for machine %q: %w", machineID, err)
	}
	defer func() { _ = tx.Rollback() }()

	exists, err := machineExists(ctx, tx, machineID)
	if err != nil {
		return nil, fmt.Errorf("relay: recording a fence conflict for machine %q: %w", machineID, err)
	}
	if !exists {
		return nil, nil
	}
	updated, err := bumpFenceConflict(ctx, tx, machineID, now)
	if err != nil {
		return nil, fmt.Errorf("relay: recording a fence conflict for machine %q: %w", machineID, err)
	}
	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("relay: recording a fence conflict for machine %q: %w", machineID, err)
	}
	return &updated, nil
}

// GetMachineFence reads the mark. Not on the RegistryStore interface -- nothing on the connection
// path asks for it, and the archive plane that would is out of scope -- but it is what a test
// asserts the committed state with, and leaving it out would mean asserting through the claim that
// is under test.
func (s *PostgresRegistryStore) GetMachineFence(ctx context.Context, machineID string) (*MachineFence, error) {
	tx, err := s.writer.begin(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()
	exists, err := machineExists(ctx, tx, machineID)
	if err != nil || !exists {
		return nil, err
	}
	fence, err := readFence(ctx, tx, machineID)
	if err != nil {
		return nil, err
	}
	return &fence, tx.Commit()
}

func machineExists(ctx context.Context, tx *sql.Tx, machineID string) (bool, error) {
	var id string
	err := tx.QueryRowContext(ctx, `SELECT "id" FROM public."Machine" WHERE "id" = $1`, machineID).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

// readFence reads the mark, answering the unclaimed default for a machine with no fence row.
//
// The row is created lazily -- the F2 split left every pre-existing machine without one, and a
// machine enrolled since acquires one on its first claim -- so "no row" has to mean the same thing
// the pre-split column defaults described: epoch 0, no writer, no conflicts.
func readFence(ctx context.Context, tx *sql.Tx, machineID string) (MachineFence, error) {
	fence, err := scanFence(machineID, tx.QueryRowContext(ctx,
		`SELECT `+fenceColumns+` FROM public."MachineFence" WHERE "machineId" = $1`, machineID))
	if errors.Is(err, sql.ErrNoRows) {
		return MachineFence{MachineID: machineID}, nil
	}
	return fence, err
}

// writeFenceClaim raises the mark and returns the row it left behind.
//
// `ON CONFLICT DO UPDATE` rather than an UPDATE, because the fence row is created lazily: a machine
// enrolled before the F2 split has none until its first claim, and once identity moved to
// `cadre-api` this service can no longer assume anything created it on the relay's behalf.
func writeFenceClaim(ctx context.Context, tx *sql.Tx, input FenceClaimInput) (MachineFence, error) {
	return scanFence(input.MachineID, tx.QueryRowContext(ctx,
		`INSERT INTO public."MachineFence" ("machineId", "fenceEpoch", "fenceWriterId", "fenceClaimedAt")
		 VALUES ($1, $2, $3, $4)
		 ON CONFLICT ("machineId") DO UPDATE SET
		   "fenceEpoch" = EXCLUDED."fenceEpoch",
		   "fenceWriterId" = EXCLUDED."fenceWriterId",
		   "fenceClaimedAt" = EXCLUDED."fenceClaimedAt"
		 RETURNING `+fenceColumns,
		input.MachineID, input.FenceEpoch, input.WriterID, input.Now))
}

// bumpFenceConflict increments the conflict counter and leaves the lease alone.
//
// The existing row is referenced by the *unqualified* table name in the `DO UPDATE SET` clause --
// `"MachineFence"."fenceConflictCount"`, not `public."MachineFence".…` -- because that is the only
// spelling Postgres accepts there for the conflict target.
func bumpFenceConflict(ctx context.Context, tx *sql.Tx, machineID string, now time.Time) (MachineFence, error) {
	return scanFence(machineID, tx.QueryRowContext(ctx,
		`INSERT INTO public."MachineFence" ("machineId", "fenceConflictCount", "fenceConflictAt")
		 VALUES ($1, 1, $2)
		 ON CONFLICT ("machineId") DO UPDATE SET
		   "fenceConflictCount" = "MachineFence"."fenceConflictCount" + 1,
		   "fenceConflictAt" = EXCLUDED."fenceConflictAt"
		 RETURNING `+fenceColumns,
		machineID, now))
}

// scanFence reads the five fence columns, in the one order fenceColumns names.
// ReadMachineFences reads several leases in one statement.
//
// `= ANY($1)` over a `text[]` rather than a generated `IN (...)` list, so the statement text is the
// same however many machines this node holds and Postgres plans it once. `pq.Array` is not
// available here -- pgx's stdlib driver takes a `[]string` for a `text[]` parameter directly -- and
// the ids are still parameters rather than interpolation, which is what keeps a machine id chosen
// by a peer out of the SQL.
//
// A machine with no row is simply absent from the map: the fence row is created lazily by the first
// claim, so "no row" means "nothing has ever claimed this lease", which is not the same as an epoch
// of zero and must not be reported as one.
func (s *PostgresRegistryStore) ReadMachineFences(ctx context.Context, machineIDs []string) (map[string]MachineFence, error) {
	fences := make(map[string]MachineFence, len(machineIDs))
	if len(machineIDs) == 0 {
		return fences, nil
	}
	rows, err := s.writer.query(ctx,
		`SELECT "machineId", `+fenceColumns+`
		   FROM public."MachineFence"
		  WHERE "machineId" = ANY($1)`, machineIDs)
	if err != nil {
		return nil, fmt.Errorf("relay: reading %d machine writer leases: %w", len(machineIDs), err)
	}
	defer func() { _ = rows.Close() }()

	for rows.Next() {
		var machineID string
		var writerID sql.NullString
		var claimedAt, conflictAt sql.NullTime
		fence := MachineFence{}
		if err := rows.Scan(&machineID, &fence.FenceEpoch, &writerID, &claimedAt,
			&fence.ConflictCount, &conflictAt); err != nil {
			return nil, fmt.Errorf("relay: reading %d machine writer leases: %w", len(machineIDs), err)
		}
		fence.MachineID = machineID
		if writerID.Valid {
			fence.WriterID = pointer(writerID.String)
		}
		if claimedAt.Valid {
			fence.ClaimedAt = pointer(claimedAt.Time)
		}
		if conflictAt.Valid {
			fence.ConflictAt = pointer(conflictAt.Time)
		}
		fences[machineID] = fence
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("relay: reading %d machine writer leases: %w", len(machineIDs), err)
	}
	return fences, nil
}

func scanFence(machineID string, row *sql.Row) (MachineFence, error) {
	fence := MachineFence{MachineID: machineID}
	var writerID sql.NullString
	var claimedAt, conflictAt sql.NullTime
	if err := row.Scan(&fence.FenceEpoch, &writerID, &claimedAt, &fence.ConflictCount, &conflictAt); err != nil {
		return MachineFence{}, err
	}
	if writerID.Valid {
		fence.WriterID = pointer(writerID.String)
	}
	if claimedAt.Valid {
		fence.ClaimedAt = pointer(claimedAt.Time)
	}
	if conflictAt.Valid {
		fence.ConflictAt = pointer(conflictAt.Time)
	}
	return fence, nil
}

// UpsertKeyGrant writes one boxed scope key.
//
// # The conflict target is the whole primary key, and that is the point
//
// `KeyGrant`'s identity is `(machineId, scope, sessionId, granteeUserId, granteeDeviceId, keyId)`.
// `keyId` is the archive key epoch, so a rotation produces a grant with a *different* identity and
// this INSERT adds it beside the old one rather than replacing it. That is what keeps a grantee
// able to open chunks written before the rotation: `listKeyGrants` returns every epoch it holds,
// and an upsert that dropped `keyId` from the target would leave exactly one grant per (scope,
// session, grantee) and revoke the rest without a word.
//
// `granteeDeviceId` is the grant's own, and that is issue #180's storage half. It used to be
// written as `”` and never anything else -- the column existed for a per-device grant nothing
// issued -- which meant a machine sealing one box per live device wrote both onto the *same* row
// and the second silently replaced the first. Now it is part of the identity it was always declared
// to be part of, so one user's two signed-in machines hold two grants side by side. `""` remains a
// legal value and is what every pre-existing row, and every daemon that predates the member,
// occupies. Same for an absent `sessionId` and an absent `keyId`, which are `”` and `0` -- the
// column defaults, spelled by KeyGrant.Session and KeyGrant.Epoch so the INSERT and the ON CONFLICT
// cannot disagree about them.
func (s *PostgresRegistryStore) UpsertKeyGrant(ctx context.Context, machineID string, grant KeyGrant) error {
	// The containment, before the statement rather than inside it. A `WHERE` could not express it:
	// there is no row to filter, only two ids to compare, and doing it here means a mismatch costs
	// no round trip and cannot be mistaken for "the machine does not exist".
	if grant.MachineID != machineID {
		return fmt.Errorf("%w: a key grant naming machine %q may not be written for machine %q",
			ErrScopeMismatch, grant.MachineID, machineID)
	}
	_, err := s.writer.exec(ctx,
		`INSERT INTO public."KeyGrant"
		   ("machineId", "scope", "sessionId", "granteeUserId", "granteeDeviceId", "keyId",
		    "boxedKey", "nonce", "senderPublicKey")
		 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
		 ON CONFLICT ("machineId", "scope", "sessionId", "granteeUserId", "granteeDeviceId", "keyId")
		 DO UPDATE SET
		   "boxedKey" = EXCLUDED."boxedKey",
		   "nonce" = EXCLUDED."nonce",
		   "senderPublicKey" = EXCLUDED."senderPublicKey"`,
		grant.MachineID, grant.Scope, grant.Session(), grant.GranteeUserID,
		grant.GranteeDeviceID, grant.Epoch(),
		grant.BoxedKey, grant.Nonce, grant.SenderPubKey,
	)
	if err != nil {
		// The machine id is safe to name; nothing else here is. `boxedKey` and `nonce` are key
		// material and `granteeUserId` is a person, so neither goes into an error a caller logs.
		return fmt.Errorf("relay: writing a key grant for machine %q: %w", grant.MachineID, err)
	}
	return nil
}

// SetMachineDefaultName records what a machine's daemon says it should be called.
//
// `AND "name" IS DISTINCT FROM $2` is what makes the boolean meaningful rather than decorative: an
// uplink re-announces on every reconnect, and without the predicate each of those would report a
// change and each change would be broadcast as a rename to everyone watching the machine.
//
// Nothing here touches `nameOverride`. A workspace that has renamed this machine keeps its name
// while the default moves underneath it, which is the whole of the inherit-versus-override rule --
// and it lives in the SQL rather than in the caller so that no future call site can forget it.
func (s *PostgresRegistryStore) SetMachineDefaultName(ctx context.Context, machineID, name string) (bool, error) {
	return s.setMachineNameColumn(ctx,
		`UPDATE public."Machine" SET "name" = $2 WHERE "id" = $1 AND "name" IS DISTINCT FROM $2`,
		machineID, name, "default name")
}

// SetMachineNameOverride sets or clears a workspace's own name for a machine.
//
// `NULLIF($2, ”)` is the clear: the column's CHECK forbids `”`, so an empty argument can only mean
// "drop the override" and writing it as NULL is the one spelling the constraint admits.
func (s *PostgresRegistryStore) SetMachineNameOverride(ctx context.Context, machineID, name string) (bool, error) {
	return s.setMachineNameColumn(ctx,
		`UPDATE public."Machine" SET "nameOverride" = NULLIF($2, '')
		  WHERE "id" = $1 AND "nameOverride" IS DISTINCT FROM NULLIF($2, '')`,
		machineID, name, "name override")
}

// setMachineNameColumn runs one of the two name updates above and reports whether a row changed.
//
// Shared because the two differ only in their statement, and the part that is easy to get wrong --
// reading RowsAffected rather than assuming a successful exec changed something -- is the part they
// have in common.
func (s *PostgresRegistryStore) setMachineNameColumn(
	ctx context.Context, statement, machineID, name, what string,
) (bool, error) {
	result, err := s.writer.exec(ctx, statement, machineID, name)
	if err != nil {
		return false, fmt.Errorf("relay: setting the %s of machine %q: %w", what, machineID, err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("relay: setting the %s of machine %q: %w", what, machineID, err)
	}
	return affected > 0, nil
}

// UpsertShare writes one explicit machine share.
//
// `ON CONFLICT DO UPDATE SET "role"` is `upsertShare`'s `update: { role }`: the composite primary
// key is `(machineId, userId)`, so re-sharing moves the role of the row that is already there rather
// than adding a second. `createdAt` is deliberately left alone by the update -- the column records
// when the person was first given access, and refreshing it on a demotion would erase that.
func (s *PostgresRegistryStore) UpsertShare(ctx context.Context, machineID, userID string, role ShareRole) error {
	_, err := s.writer.exec(ctx,
		`INSERT INTO public."Share" ("machineId", "userId", "role")
		 VALUES ($1, $2, $3)
		 ON CONFLICT ("machineId", "userId") DO UPDATE SET "role" = EXCLUDED."role"`,
		machineID, userID, string(role),
	)
	if err != nil {
		// The machine id is named and the user id is not, for UpsertKeyGrant's reason: a person's id
		// in an error string ends up in a log that a machine id does not make any less useful.
		return fmt.Errorf("relay: writing a share on machine %q: %w", machineID, err)
	}
	return nil
}

// ReplaceMachineRoleGrid rewrites a machine's whole role grid.
//
// # One statement, and no transaction, because the key space is closed
//
// The obvious shape is DELETE-then-INSERT inside a transaction, and it is not needed here: GridRoles
// is the complete set of rows this table may hold for one machine -- the request requires all four,
// and `MachineRolePolicy_workspaceRole_check` refuses a fifth -- so a four-row upsert leaves exactly
// the grid that was asked for with nothing stale behind it. One statement is also atomic by
// definition, which is the property that matters: a grid half-written by a failed second statement
// would be a permission set nobody chose.
//
// `createdAt` is left alone by the update, as UpsertShare leaves it: the column records when this
// machine first had a grid written, and refreshing it on every edit would erase that.
func (s *PostgresRegistryStore) ReplaceMachineRoleGrid(ctx context.Context, machineID string, grid map[Role]Permission) error {
	args := make([]any, 0, 1+2*len(GridRoles))
	args = append(args, machineID)
	values := make([]string, 0, len(GridRoles))
	for _, role := range GridRoles {
		permission, ok := grid[role]
		if !ok {
			// Unreachable through the route, which decodes a schema requiring all four. Refused
			// rather than defaulted, because a store that silently invented a permission would
			// turn a decoding bug into a grant.
			return fmt.Errorf("relay: writing the role grid of machine %q: no permission for %q",
				machineID, role)
		}
		values = append(values, fmt.Sprintf("($1, $%d, $%d, CURRENT_TIMESTAMP)", len(args)+1, len(args)+2))
		args = append(args, string(role), string(permission))
	}
	_, err := s.writer.exec(ctx,
		`INSERT INTO public."MachineRolePolicy" ("machineId", "workspaceRole", "permission", "updatedAt")
		 VALUES `+strings.Join(values, ", ")+`
		 ON CONFLICT ("machineId", "workspaceRole") DO UPDATE
		    SET "permission" = EXCLUDED."permission", "updatedAt" = EXCLUDED."updatedAt"`,
		args...,
	)
	if err != nil {
		return fmt.Errorf("relay: writing the role grid of machine %q: %w", machineID, err)
	}
	return nil
}

// SetMachineShared flips one machine's sharing switch.
//
// **The only write this relay makes to `public."Machine"`.** `touchMachine` was deliberately not
// ported (see the RegistryStore contract for what this relay does and does not write to that table),
// so a reader who expects the machine row to be read-only here is right about every column but this
// one -- which exists precisely to be flipped from a settings page.
//
// No `RETURNING` and no rows-affected check. A machine id that matches nothing updates nothing and
// reports success, which is correct rather than lax: `ownerOnly` has already read the row and proved
// the caller owns it, so a zero here means the machine was deleted between the check and the write,
// and there is no state left for the caller to be told about.
func (s *PostgresRegistryStore) SetMachineShared(ctx context.Context, machineID string, shared bool) error {
	_, err := s.writer.exec(ctx,
		`UPDATE public."Machine" SET "shared" = $2 WHERE "id" = $1`,
		machineID, shared,
	)
	if err != nil {
		return fmt.Errorf("relay: writing the sharing switch of machine %q: %w", machineID, err)
	}
	return nil
}

// TouchMachine records when a machine's uplink last checked in (#169 §B Q4), keeping
// `Machine.lastSeenAt` current so operators and clients can tell offline machines from gone ones.
func (s *PostgresRegistryStore) TouchMachine(ctx context.Context, machineID string, now time.Time) error {
	_, err := s.writer.exec(ctx,
		`UPDATE public."Machine" SET "lastSeenAt" = $2 WHERE "id" = $1`,
		machineID, now.UTC(),
	)
	if err != nil {
		return fmt.Errorf("relay: touching lastSeenAt for machine %q: %w", machineID, err)
	}
	return nil
}

// DeleteShare removes one explicit machine share and reports whether a row was there.
//
// Deleting nothing is not an error -- two owners revoking the same share is one end state -- but it
// is distinguishable, because the route decides whether anything is announced from exactly this
// answer. See the DeleteShare contract on RegistryStore.
func (s *PostgresRegistryStore) DeleteShare(ctx context.Context, machineID, userID string) (bool, error) {
	result, err := s.writer.exec(ctx,
		`DELETE FROM public."Share" WHERE "machineId" = $1 AND "userId" = $2`,
		machineID, userID,
	)
	if err != nil {
		return false, fmt.Errorf("relay: deleting a share on machine %q: %w", machineID, err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("relay: deleting a share on machine %q: %w", machineID, err)
	}
	return affected > 0, nil
}

// ReplaceSessionMentions rewrites one session's mention rows to exactly `pending`.
//
// DELETE-then-INSERT **inside a transaction**, unlike ReplaceMachineRoleGrid's single upsert. The
// grid can use one statement because its row set is fixed and known (four workspace roles); this row
// set is whoever happens to be owed an answer, so rows that should now be gone cannot be identified
// by an upsert and have to be deleted. Serializable is not needed -- the writer is one uplink per
// machine, and the fence guarantees that -- but atomicity is: a half-applied replace is a badge that
// says something nobody computed.
//
// # Isolation
//
// **Serializable**, like `ClaimMachineFence` and for a related reason. Two concurrent replaces for
// one session both DELETE (matching nothing) and then INSERT *different* primary keys, and the
// committed result is the union of two maps -- a state neither writer described. The uplink fence
// makes concurrent writers rare rather than impossible: it decides who owns the identity next, and
// does not serialise a handler already in flight. A serialization failure surfaces as an error the
// caller logs; the daemon's next change writes the complete map again.
//
// A count of zero or below is dropped rather than written. `Mention_count_check` would refuse it
// anyway; filtering here means a daemon that sends `{"u-2": 0}` (a shape the protocol permits, since
// the schema only requires a number) is *understood* as a clear rather than failing the whole write
// and leaving the previous count standing.
func (s *PostgresRegistryStore) ReplaceSessionMentions(ctx context.Context, input SessionMentions) error {
	tx, err := s.writer.begin(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable})
	if err != nil {
		return fmt.Errorf("relay: replacing the mentions of session %q: %w", input.SessionID, err)
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx,
		`DELETE FROM public."Mention" WHERE "machineId" = $1 AND "sessionId" = $2`,
		input.MachineID, input.SessionID,
	); err != nil {
		return fmt.Errorf("relay: clearing the mentions of session %q: %w", input.SessionID, err)
	}

	for userID, count := range input.Pending {
		if count <= 0 || userID == "" {
			continue
		}
		// `lastFromUserId` and `lastAt` are nullable, and "" / zero-time mean "the daemon did not
		// say" rather than "nobody sent it" -- stored as NULL so a reader cannot mistake an empty
		// string for a user id.
		var from any
		if input.From != "" {
			from = input.From
		}
		var at any
		if !input.At.IsZero() {
			at = input.At
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO public."Mention"
			     ("machineId", "sessionId", "userId", count, "lastFromUserId", "lastAt", "updatedAt")
			 VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)`,
			input.MachineID, input.SessionID, userID, count, from, at,
		); err != nil {
			return fmt.Errorf("relay: writing a mention of session %q: %w", input.SessionID, err)
		}
	}

	if err := tx.Commit(); err != nil {
		return fmt.Errorf("relay: committing the mentions of session %q: %w", input.SessionID, err)
	}
	return nil
}

// UpsertShareManifest stores an owner-signed share-list manifest with monotonic version
// enforcement inside a serializable transaction (issues #941, #981).
func (s *PostgresRegistryStore) UpsertShareManifest(ctx context.Context, machineID string, signed SignedShareManifest) error {
	if signed.Manifest.MachineID != machineID {
		return fmt.Errorf("%w: manifest names %q, route is %q", ErrScopeMismatch, signed.Manifest.MachineID, machineID)
	}
	canonical, err := CanonicalShareManifestBytes(signed.Manifest)
	if err != nil {
		return err
	}
	manifestJSON := string(canonical[len(ShareManifestDomainPrefix):])

	tx, err := s.writer.begin(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable})
	if err != nil {
		return fmt.Errorf("relay: storing the share manifest of machine %q: %w", machineID, err)
	}
	defer func() { _ = tx.Rollback() }()

	var currentVersion int64
	var currentJSON, currentSig string
	err = tx.QueryRowContext(ctx,
		`SELECT "version", "manifestJson", "signature" FROM public."MachineShareManifest" WHERE "machineId" = $1`,
		machineID,
	).Scan(&currentVersion, &currentJSON, &currentSig)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return fmt.Errorf("relay: reading existing share manifest of machine %q: %w", machineID, err)
	}
	if err == nil {
		if signed.Manifest.Version < currentVersion {
			return ErrManifestVersionConflict
		}
		if signed.Manifest.Version == currentVersion {
			if currentJSON == manifestJSON && currentSig == signed.Sig {
				return nil
			}
			return ErrManifestVersionConflict
		}
	}

	if _, err := tx.ExecContext(ctx,
		`INSERT INTO public."MachineShareManifest" ("machineId", "version", "manifestJson", "signature", "ownerUpk", "updatedAt")
		 VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP)
		 ON CONFLICT ("machineId") DO UPDATE SET
		   "version"      = EXCLUDED."version",
		   "manifestJson" = EXCLUDED."manifestJson",
		   "signature"    = EXCLUDED."signature",
		   "ownerUpk"     = EXCLUDED."ownerUpk",
		   "updatedAt"    = CURRENT_TIMESTAMP`,
		machineID, signed.Manifest.Version, manifestJSON, signed.Sig, signed.Manifest.OwnerUPK,
	); err != nil {
		return fmt.Errorf("relay: writing the share manifest of machine %q: %w", machineID, err)
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("relay: committing the share manifest of machine %q: %w", machineID, err)
	}
	return nil
}
