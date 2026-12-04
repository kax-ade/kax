package registry

import (
	"context"
	"fmt"
)

// Account IDs are generated CUIDs. This marker keeps the existing non-null text fields
// readable across rolling deployments while retaining no identifier for the erased account.
const erasedAccount = "erased:account"

// ScrubErasedAccounts clears at most limit inactive owners and limit human release actors.
// The registry writes only its own tables. The User lookup uses the same database as publish
// authorization, so a committed account erasure is sufficient for a later pass to find it.
func (s *Store) ScrubErasedAccounts(ctx context.Context, limit int) (int64, error) {
	if limit <= 0 {
		return 0, fmt.Errorf("registry: erasure batch limit must be positive")
	}
	tx, err := s.writer.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()

	owners, err := tx.ExecContext(ctx, `
		WITH candidates AS (
			SELECT p.name FROM publisher p
			WHERE p.owner_user_id <> $1
			  AND NOT EXISTS (SELECT 1 FROM public."User" u WHERE u.id = p.owner_user_id)
			ORDER BY p.name LIMIT $2 FOR UPDATE OF p SKIP LOCKED
		)
		UPDATE publisher p SET owner_user_id = $1
		FROM candidates c WHERE p.name = c.name`, erasedAccount, limit)
	if err != nil {
		return 0, fmt.Errorf("registry: scrubbing erased publisher owners: %w", err)
	}
	actors, err := tx.ExecContext(ctx, `
		WITH candidates AS (
			SELECT v.plugin_id, v.version FROM plugin_version v
			WHERE v.published_by <> $1 AND NOT starts_with(v.published_by, $3)
			  AND NOT EXISTS (SELECT 1 FROM public."User" u WHERE u.id = v.published_by)
			ORDER BY v.plugin_id, v.version LIMIT $2 FOR UPDATE OF v SKIP LOCKED
		)
		UPDATE plugin_version v SET published_by = $1
		FROM candidates c WHERE v.plugin_id = c.plugin_id AND v.version = c.version`,
		erasedAccount, limit, workflowActorPrefix)
	if err != nil {
		return 0, fmt.Errorf("registry: scrubbing erased publication actors: %w", err)
	}
	ownerCount, err := owners.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("registry: counting scrubbed publisher owners: %w", err)
	}
	actorCount, err := actors.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("registry: counting scrubbed publication actors: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("registry: committing account scrub: %w", err)
	}
	return ownerCount + actorCount, nil
}
