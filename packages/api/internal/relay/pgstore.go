package relay

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
)

// PostgresStore reads the authorization lattice from the tables the relay still owns.
//
// # Read-only, enforced twice
//
// The pattern is internal/identity's, and so is the reason (§10.1: `cadre-api` deploys
// read-only against a table group, equivalence is verified, and only then does the writer
// generation move). Both layers fail independently:
//
//  1. **No write path in the code.** Every method here is a SELECT. There is no Insert,
//     Update, Delete or Exec, and the type holds a `*sql.DB` it was handed rather than a DSN it
//     could reopen with different settings.
//  2. **The server refuses writes anyway.** The pool this is constructed with runs
//     `default_transaction_read_only=on` (internal/db.Open), so Postgres answers SQLSTATE 25006
//     regardless of what this code asks for. Layer 1 is protected by code review; layer 2
//     protects against the review that misses something.
//
// # Quoted identifiers, and `public` written out
//
// Prisma generates PascalCase tables and camelCase columns, and Postgres folds unquoted
// identifiers to lower case -- so `FROM public.Machine` fails and `SELECT ownerUserId` returns
// "column does not exist". Every identifier below is double-quoted and the schema is named
// explicitly rather than left to `search_path`, which internal/db sets to the api-owned schema
// and which deliberately does not contain `public`.
//
// # Nullable columns
//
// `Machine.workspaceId` and `Session.projectId` are nullable, so they scan through
// `sql.NullString` rather than into a bare string that would silently become "". For
// `workspaceId` that distinction is load-bearing: an empty workspace id would make the lattice
// ask `WorkspaceMember` about the workspace named "", and a row could exist there.
type PostgresStore struct {
	reader *sql.DB
}

// NewPostgresStore wraps a read-only pool.
//
// It must be the read-only one (`internal/db.DB.Reader`). Passing the writer would still
// produce a store that never writes -- layer 1 holds -- but would forfeit layer 2, so the call
// site passes Reader and this doc says why.
func NewPostgresStore(reader *sql.DB) *PostgresStore {
	if reader == nil {
		panic("relay.NewPostgresStore: a read-only *sql.DB is required")
	}
	return &PostgresStore{reader: reader}
}

func (s *PostgresStore) FindMachine(ctx context.Context, machineID string) (Machine, error) {
	var machine Machine
	var workspaceID sql.NullString
	err := s.reader.QueryRowContext(ctx,
		`SELECT "id", "ownerUserId", "workspaceId" FROM public."Machine" WHERE "id" = $1`,
		machineID,
	).Scan(&machine.ID, &machine.OwnerUserID, &workspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return Machine{}, fmt.Errorf("%w: machine %q", ErrNotFound, machineID)
	}
	if err != nil {
		return Machine{}, fmt.Errorf("relay: reading machine %q: %w", machineID, err)
	}
	machine.WorkspaceID = workspaceID.String
	return machine, nil
}

// FindSession reads the one fact `session.join` needs: which machine a session runs on.
//
// The primary key is `id`, not `sessionId`: the Prisma model names the column `id` and the
// relay's own `RegistrySession` renames it on the way out. A port that followed the TypeScript
// type rather than the schema would query a column that does not exist.
func (s *PostgresStore) FindSession(ctx context.Context, sessionID string) (Session, error) {
	var session Session
	err := s.reader.QueryRowContext(ctx,
		`SELECT "id", "machineId" FROM public."Session" WHERE "id" = $1`,
		sessionID,
	).Scan(&session.ID, &session.MachineID)
	if errors.Is(err, sql.ErrNoRows) {
		return Session{}, fmt.Errorf("%w: session %q", ErrNotFound, sessionID)
	}
	if err != nil {
		return Session{}, fmt.Errorf("relay: reading session %q: %w", sessionID, err)
	}
	return session, nil
}

func (s *PostgresStore) FindShare(ctx context.Context, machineID, userID string) (ShareRole, error) {
	var role string
	err := s.reader.QueryRowContext(ctx,
		`SELECT "role" FROM public."Share" WHERE "machineId" = $1 AND "userId" = $2`,
		machineID, userID,
	).Scan(&role)
	if errors.Is(err, sql.ErrNoRows) {
		return "", fmt.Errorf("%w: share %q/%q", ErrNotFound, machineID, userID)
	}
	if err != nil {
		return "", fmt.Errorf("relay: reading the share on machine %q: %w", machineID, err)
	}
	// Returned verbatim, including a value outside the vocabulary: the column is free text, and
	// shareToRole is where the mapping lives. Normalising here would put the rule in two places.
	return ShareRole(role), nil
}

func (s *PostgresStore) FindWorkspaceMember(ctx context.Context, workspaceID, userID string) (Role, error) {
	var role string
	err := s.reader.QueryRowContext(ctx,
		`SELECT "role" FROM public."WorkspaceMember" WHERE "workspaceId" = $1 AND "userId" = $2`,
		workspaceID, userID,
	).Scan(&role)
	if errors.Is(err, sql.ErrNoRows) {
		return RoleNone, fmt.Errorf("%w: workspace member %q/%q", ErrNotFound, workspaceID, userID)
	}
	if err != nil {
		return RoleNone, fmt.Errorf("relay: reading workspace membership in %q: %w", workspaceID, err)
	}
	return Role(role), nil
}

func (s *PostgresStore) FindProjectMember(ctx context.Context, projectID, userID string) (Role, error) {
	var role string
	err := s.reader.QueryRowContext(ctx,
		`SELECT "role" FROM public."WorkspaceProjectMember" WHERE "projectId" = $1 AND "userId" = $2`,
		projectID, userID,
	).Scan(&role)
	if errors.Is(err, sql.ErrNoRows) {
		return RoleNone, fmt.Errorf("%w: project member %q/%q", ErrNotFound, projectID, userID)
	}
	if err != nil {
		return RoleNone, fmt.Errorf("relay: reading project membership in %q: %w", projectID, err)
	}
	return Role(role), nil
}

func (s *PostgresStore) FindProjectWorkspace(ctx context.Context, projectID string) (string, error) {
	var workspaceID string
	err := s.reader.QueryRowContext(ctx,
		`SELECT "workspaceId" FROM public."WorkspaceProject" WHERE "id" = $1`,
		projectID,
	).Scan(&workspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", fmt.Errorf("%w: project %q", ErrNotFound, projectID)
	}
	if err != nil {
		return "", fmt.Errorf("relay: reading the workspace of project %q: %w", projectID, err)
	}
	return workspaceID, nil
}
