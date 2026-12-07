package org

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// UserSelectionMemory is one user's roamed scope selection snapshot (`public."UserSelectionMemory"`).
type UserSelectionMemory struct {
	UserID    string
	Version   int
	State     json.RawMessage
	UpdatedAt time.Time
}

// ErrSelectionMemoryConflict signals a lineage mismatch (`baseUpdatedAt` != stored `updatedAt`).
var ErrSelectionMemoryConflict = errors.New("selection memory conflict")

// SelectionMemoryConflictError carries the authoritative row that won the race so the caller can
// hydrate from it without a second round trip.
type SelectionMemoryConflictError struct {
	Current *UserSelectionMemory
}

func (e *SelectionMemoryConflictError) Error() string { return ErrSelectionMemoryConflict.Error() }
func (e *SelectionMemoryConflictError) Unwrap() error { return ErrSelectionMemoryConflict }

// GetUserSelectionMemory returns the user's stored selection memory, or `(zero, false, nil)` when
// never written.
func (r *Repository) GetUserSelectionMemory(ctx context.Context, userID string) (UserSelectionMemory, bool, error) {
	var row UserSelectionMemory
	var rawState []byte
	err := r.reader.QueryRowContext(ctx,
		`SELECT "userId", "version", "state", "updatedAt"
		   FROM public."UserSelectionMemory"
		  WHERE "userId" = $1`, userID).
		Scan(&row.UserID, &row.Version, &rawState, &row.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return UserSelectionMemory{}, false, nil
	}
	if err != nil {
		return UserSelectionMemory{}, false, fmt.Errorf("org: reading user selection memory: %w", err)
	}
	row.State = json.RawMessage(rawState)
	row.UpdatedAt = row.UpdatedAt.UTC().Truncate(time.Millisecond)
	return row, true, nil
}

// PutUserSelectionMemory writes the user's selection memory atomically under lineage concurrency.
//
// `baseUpdatedAt == nil` succeeds only when no row exists yet. A non-nil `baseUpdatedAt` succeeds
// only when a row exists with the exact same millisecond `updatedAt`. Any mismatch returns
// `*SelectionMemoryConflictError` carrying the current authoritative row.
func (s *Session) PutUserSelectionMemory(
	ctx context.Context,
	userID string,
	version int,
	state json.RawMessage,
	baseUpdatedAt *time.Time,
	now time.Time,
) (UserSelectionMemory, error) {
	nowMS := now.UTC().Truncate(time.Millisecond)

	if baseUpdatedAt == nil {
		// Atomic insert-if-absent: two concurrent first uploads never collide with a 500 unique
		// violation — the loser falls through and reads the winning row to return 409.
		res, err := s.tx.ExecContext(ctx,
			`INSERT INTO public."UserSelectionMemory" ("userId", "version", "state", "updatedAt")
			 VALUES ($1, $2, $3::jsonb, $4)
			 ON CONFLICT ("userId") DO NOTHING`,
			userID, version, string(state), nowMS)
		if err != nil {
			return UserSelectionMemory{}, fmt.Errorf("org: inserting user selection memory: %w", err)
		}
		affected, err := res.RowsAffected()
		if err != nil {
			return UserSelectionMemory{}, fmt.Errorf("org: checking user selection memory insert: %w", err)
		}
		if affected == 1 {
			return UserSelectionMemory{
				UserID:    userID,
				Version:   version,
				State:     state,
				UpdatedAt: nowMS,
			}, nil
		}
		var existing UserSelectionMemory
		var rawState []byte
		err = s.tx.QueryRowContext(ctx,
			`SELECT "userId", "version", "state", "updatedAt"
			   FROM public."UserSelectionMemory"
			  WHERE "userId" = $1`, userID).
			Scan(&existing.UserID, &existing.Version, &rawState, &existing.UpdatedAt)
		if errors.Is(err, sql.ErrNoRows) {
			return UserSelectionMemory{}, &SelectionMemoryConflictError{Current: nil}
		}
		if err != nil {
			return UserSelectionMemory{}, fmt.Errorf("org: reading conflicting user selection memory: %w", err)
		}
		existing.State = json.RawMessage(rawState)
		existing.UpdatedAt = existing.UpdatedAt.UTC().Truncate(time.Millisecond)
		return UserSelectionMemory{}, &SelectionMemoryConflictError{Current: &existing}
	}

	var existing UserSelectionMemory
	var rawState []byte
	err := s.tx.QueryRowContext(ctx,
		`SELECT "userId", "version", "state", "updatedAt"
		   FROM public."UserSelectionMemory"
		  WHERE "userId" = $1
		    FOR UPDATE`, userID).
		Scan(&existing.UserID, &existing.Version, &rawState, &existing.UpdatedAt)

	if errors.Is(err, sql.ErrNoRows) {
		return UserSelectionMemory{}, &SelectionMemoryConflictError{Current: nil}
	}
	if err != nil {
		return UserSelectionMemory{}, fmt.Errorf("org: locking user selection memory: %w", err)
	}

	existing.State = json.RawMessage(rawState)
	existing.UpdatedAt = existing.UpdatedAt.UTC().Truncate(time.Millisecond)

	if !existing.UpdatedAt.Equal(baseUpdatedAt.UTC().Truncate(time.Millisecond)) {
		cur := existing
		return UserSelectionMemory{}, &SelectionMemoryConflictError{Current: &cur}
	}

	nextMS := nowMS
	if !nextMS.After(existing.UpdatedAt) {
		// Guarantee strict monotonic progression across rapid consecutive writes in the same ms.
		nextMS = existing.UpdatedAt.Add(time.Millisecond)
	}
	if _, err := s.tx.ExecContext(ctx,
		`UPDATE public."UserSelectionMemory"
		    SET "version" = $2, "state" = $3::jsonb, "updatedAt" = $4
		  WHERE "userId" = $1`,
		userID, version, string(state), nextMS); err != nil {
		return UserSelectionMemory{}, fmt.Errorf("org: updating user selection memory: %w", err)
	}
	return UserSelectionMemory{
		UserID:    userID,
		Version:   version,
		State:     state,
		UpdatedAt: nextMS,
	}, nil
}
