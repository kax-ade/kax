package org

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/lifecycle"
)

// OwnedMachinesLocked counts the machines an account owns, holding the account's row lock for the
// rest of the transaction (#747's machine quota).
//
// The lock is what makes the quota a bound rather than a suggestion: without it two enrolments for
// one account arrive together, both count N-1, and both insert. With it the second waits for the
// first to commit and then counts N. It is the account's row and not a table lock, so enrolments
// for different accounts do not serialise against each other.
//
// FOR NO KEY UPDATE rather than FOR UPDATE: it serialises against another enrolment and against
// DeleteAccount / SuspendAccount (which take FOR UPDATE), but not against the ordinary inserts that
// merely reference the user (a device, a refresh token), which take FOR KEY SHARE. The caller takes
// it before touching the auth key, so an enrolment locks User then AuthKey -- the order a deletion
// uses -- and the two cannot deadlock.
func (s *Session) OwnedMachinesLocked(ctx context.Context, userID string) (int, error) {
	var found string
	err := s.tx.QueryRowContext(ctx,
		`SELECT "id" FROM public."User" WHERE "id" = $1 FOR NO KEY UPDATE`, userID).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, fmt.Errorf("%w: no account %q", ErrNotFound, userID)
	}
	if err != nil {
		return 0, fmt.Errorf("org: locking the account to count its machines: %w", err)
	}
	var count int
	if err := s.tx.QueryRowContext(ctx,
		`SELECT count(*) FROM public."Machine" WHERE "ownerUserId" = $1`, userID).Scan(&count); err != nil {
		return 0, fmt.Errorf("org: counting the account's machines: %w", err)
	}
	return count, nil
}

// OwnedMachine is one machine in the operator's listing.
type OwnedMachine struct {
	ID          string    `json:"id"`
	Name        string    `json:"name"`
	WorkspaceID string    `json:"workspaceId,omitempty"`
	CreatedAt   time.Time `json:"createdAt"`
	Sessions    int       `json:"sessions"`
}

// MachinesOf lists the machines an account owns, oldest first -- what an operator reads before
// removing one to bring an account back under its quota.
func MachinesOf(ctx context.Context, q lifecycle.Querier, userID string) ([]OwnedMachine, error) {
	rows, err := q.QueryContext(ctx, `
		SELECT m."id", m."name", COALESCE(m."workspaceId", ''), m."createdAt",
		       (SELECT count(*) FROM public."Session" s WHERE s."machineId" = m."id")
		  FROM public."Machine" m
		 WHERE m."ownerUserId" = $1
		 ORDER BY m."createdAt", m."id"`, userID)
	if err != nil {
		return nil, fmt.Errorf("org: listing an account's machines: %w", err)
	}
	defer func() { _ = rows.Close() }()
	machines := []OwnedMachine{}
	for rows.Next() {
		var machine OwnedMachine
		if err := rows.Scan(&machine.ID, &machine.Name, &machine.WorkspaceID, &machine.CreatedAt, &machine.Sessions); err != nil {
			return nil, fmt.Errorf("org: listing an account's machines: %w", err)
		}
		machines = append(machines, machine)
	}
	return machines, rows.Err()
}

// RemoveMachine deletes one machine and everything that is its -- sessions, checkouts, fence, the
// shares and key grants that name it (mentions and role policies cascade) -- and bumps its
// authorization epoch so its token stops verifying and the relay drops its uplink. The operator's
// remedy for an account at its machine quota (#747); the machine's owner re-enrols it if it is
// still in use. Its session archives are the owner's and are left alone. ErrNotFound when there is
// no such machine.
func (s *Session) RemoveMachine(ctx context.Context, store *lifecycle.Store, machineID string) error {
	if store == nil {
		return errors.New("org: RemoveMachine needs the lifecycle store to revoke the machine's token")
	}
	var found string
	err := s.tx.QueryRowContext(ctx,
		`SELECT "id" FROM public."Machine" WHERE "id" = $1 FOR UPDATE`, machineID).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return fmt.Errorf("%w: no machine %q", ErrNotFound, machineID)
	}
	if err != nil {
		return fmt.Errorf("org: locking the machine to remove: %w", err)
	}
	machines := []string{machineID}
	if err := s.steps(ctx, []step{
		{"the machine's key grants", `DELETE FROM public."KeyGrant" WHERE "machineId" = $1`, []any{machineID}},
		{"the machine's shares", `DELETE FROM public."Share" WHERE "machineId" = $1`, []any{machineID}},
		// Issue #169 §B Q4: a removed/gone machine can never finish uploading, so seal its active
		// archives as `partial` rather than leaving them perpetually active.
		{"sealing the machine's active archives", `UPDATE public."SessionArchive" SET "status" = 'partial', "updatedAt" = now() WHERE "machineId" = $1 AND "status" = 'active'`, []any{machineID}},
	}); err != nil {
		return err
	}
	if err := s.deleteMachineRows(ctx, machines); err != nil {
		return err
	}
	if _, err := store.BumpEpoch(ctx, s.tx, lifecycle.Subject{Kind: lifecycle.KindMachine, ID: machineID},
		lifecycle.ReasonDeleted, lifecycle.Detail{}); err != nil {
		return fmt.Errorf("org: revoking machine %q: %w", machineID, err)
	}
	return nil
}
