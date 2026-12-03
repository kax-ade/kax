package lifecycle

import (
	"context"
	"database/sql"
	"fmt"
)

// LockPublishingOwner coordinates account erasure with registry writes without row-lock
// privileges on identity tables. Erasure needs an exclusive lock. Publishes can share it.
func LockPublishingOwner(ctx context.Context, tx *sql.Tx, userID string, exclusive bool) error {
	query := `SELECT pg_advisory_xact_lock_shared(hashtextextended('cadre.publisher-owner:' || $1, 0))`
	if exclusive {
		query = `SELECT pg_advisory_xact_lock(hashtextextended('cadre.publisher-owner:' || $1, 0))`
	}
	_, err := tx.ExecContext(ctx, query, userID)
	if err != nil {
		return fmt.Errorf("locking registry publisher owner: %w", err)
	}
	return nil
}
