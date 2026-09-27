package lifecycle

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
)

// The account suspension table (migration 00015, #747). Here because this store is what knows
// the owned schema's name; what a suspension *means* -- refused mints, an epoch bump -- is the
// callers'.

func (s *Store) suspensions() string { return s.schema + ".account_suspension" }

// SuspensionTable is the qualified table name, for a read that joins it (the operator's listing).
func (s *Store) SuspensionTable() string { return s.suspensions() }

// Suspend records a suspension, or updates the reason of an existing one -- an empty reason keeps
// the one already recorded, so suspending again to re-revoke does not erase the evidence. It reports whether the
// account was not already suspended. The caller's transaction, for BumpEpoch's reason: the
// suspension and the revocation that makes it immediate commit together or not at all.
func (s *Store) Suspend(ctx context.Context, tx *sql.Tx, userID, reason string) (bool, error) {
	if tx == nil {
		return false, errors.New("lifecycle: Suspend requires the caller's transaction")
	}
	var inserted bool
	err := tx.QueryRowContext(ctx,
		`INSERT INTO `+s.suspensions()+` (user_id, reason) VALUES ($1, $2)
		 ON CONFLICT (user_id) DO UPDATE
		   SET reason = COALESCE(NULLIF(EXCLUDED.reason, ''), `+s.suspensions()+`.reason)
		 RETURNING (xmax = 0)`, userID, reason).Scan(&inserted)
	if err != nil {
		return false, fmt.Errorf("lifecycle: suspending %q: %w", userID, err)
	}
	return inserted, nil
}

// Unsuspend lifts a suspension. It reports whether there was one.
func (s *Store) Unsuspend(ctx context.Context, tx *sql.Tx, userID string) (bool, error) {
	if tx == nil {
		return false, errors.New("lifecycle: Unsuspend requires the caller's transaction")
	}
	result, err := tx.ExecContext(ctx, `DELETE FROM `+s.suspensions()+` WHERE user_id = $1`, userID)
	if err != nil {
		return false, fmt.Errorf("lifecycle: lifting the suspension of %q: %w", userID, err)
	}
	n, _ := result.RowsAffected()
	return n > 0, nil
}

// Suspended reports whether a principal may not be issued a token: a user that is suspended, or
// a machine whose owner is. A device is its user's, and callers ask about the user.
//
// Any Querier: the mint paths read it on their write transaction where they have one, and on the
// reader pool where they do not (`POST /auth/verify`).
func (s *Store) Suspended(ctx context.Context, q Querier, kind Kind, id string) (bool, error) {
	var query string
	switch kind {
	case KindUser:
		query = `SELECT EXISTS (SELECT 1 FROM ` + s.suspensions() + ` WHERE user_id = $1)`
	case KindMachine:
		query = `SELECT EXISTS (
		           SELECT 1 FROM ` + s.suspensions() + ` sus
		             JOIN public."Machine" m ON m."ownerUserId" = sus.user_id
		            WHERE m."id" = $1)`
	default:
		return false, fmt.Errorf("lifecycle: %q is not a principal a suspension applies to", kind)
	}
	var suspended bool
	if err := q.QueryRowContext(ctx, query, id).Scan(&suspended); err != nil {
		return false, fmt.Errorf("lifecycle: reading whether %s:%s is suspended: %w", kind, id, err)
	}
	return suspended, nil
}
