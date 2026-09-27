package accounts

import (
	"context"
	"time"
)

// UnverifiedSweepInterval is how often cadre-api looks for unconfirmed sign-ups to expire (#880).
// An hour against a 24-hour confirmation window: an expired sign-up lingers at most an hour past
// its link, and registration releases one on demand anyway (ReleaseExpiredUnverified), so this is
// housekeeping rather than the fix.
const UnverifiedSweepInterval = time.Hour

// unverifiedSweepBatch bounds one pass, so a backlog is worked through over several.
const unverifiedSweepBatch = 500

// SweepExpiredUnverified deletes accounts whose email confirmation expired unused and that own
// nothing, and reports how many it deleted. Each deletion is its own transaction, re-checked under
// a row lock, so a confirmation landing mid-sweep wins.
//
// Only for a deployment that requires verification: where it is not required an unverified row
// is an account that can sign in, and the caller does not run this.
func SweepExpiredUnverified(ctx context.Context, writer *Writer, now time.Time) (int, error) {
	return sweepExpiredUnverified(ctx, writer, now, unverifiedSweepBatch)
}

func sweepExpiredUnverified(ctx context.Context, writer *Writer, now time.Time, batch int) (int, error) {
	deleted := 0
	var cursor UnverifiedCursor
	for {
		var ids []string
		if err := writer.Do(ctx, func(ctx context.Context, s *Session) error {
			var err error
			ids, cursor, err = s.ExpiredUnverifiedUserIDs(ctx, cursor, now, batch)
			return err
		}); err != nil {
			return deleted, err
		}
		for _, id := range ids {
			var gone bool
			if err := writer.Do(ctx, func(ctx context.Context, s *Session) error {
				var err error
				gone, err = s.DeleteExpiredUnverified(ctx, id, now)
				return err
			}); err != nil {
				return deleted, err
			}
			if gone {
				deleted++
			}
		}
		// The cursor has moved past every account in this batch, deletable or not, so a run of
		// accounts that own something cannot hold the sweep at the same place pass after pass.
		if len(ids) < batch {
			return deleted, nil
		}
	}
}
