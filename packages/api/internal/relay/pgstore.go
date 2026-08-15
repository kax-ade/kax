package relay

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/db"
)

// PostgresStore reads the authorization lattice and the identity facts a registry event carries.
//
// # Read-only, enforced three times now
//
// The pattern is internal/identity's, and so is the reason (§10.1: `cadre-api` deploys
// read-only against a table group, equivalence is verified, and only then does the writer
// generation move). Each layer fails independently:
//
//  1. **No write path in the code.** Every method here is a SELECT.
//  2. **No write path in the *handle*.** The type holds an IdentityReader, which exposes
//     `queryRow` and `query` and nothing else -- no Exec, no BeginTx, and no way back to the
//     `*sql.DB`. Since the registry write side arrived this is the layer that matters: layer 1 is
//     protected by code review, and a review is exactly what a second writer in this file would
//     have to get past. It cannot compile.
//  3. **The server refuses writes anyway.** The pool behind that handle runs
//     `default_transaction_read_only=on` (internal/db.Open), so Postgres answers SQLSTATE 25006
//     regardless of what this code asks for.
//
// See dbhandles.go for the whole split and for what it does *not* enforce.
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
	reader IdentityReader
}

// NewPostgresStores builds both halves of §10.1's split over one `*db.DB`, and is the **only**
// exported way to build either.
//
// The pairing is the point. A separate `NewPostgresStore(pool)` and `NewPostgresRegistryStore(pool)`
// would let a call site hand the writer to the lattice or the reader to the registry, and the
// second of those fails at runtime with SQLSTATE 25006 on the first fence claim -- at whichever
// hour a duplicate identity first appears, which is the worst possible time to discover a wiring
// mistake. Here the mistake is not expressible: the constructors that take a pool are unexported,
// and this one reads `database.Reader` and `database.Writer` itself.
func NewPostgresStores(database *db.DB) (*PostgresStore, *PostgresRegistryStore) {
	if database == nil {
		panic("relay.NewPostgresStores: a *db.DB is required")
	}
	return newPostgresStore(newIdentityReader(database.Reader)),
		newPostgresRegistryStore(newRegistryWriter(database.Writer))
}

func newPostgresStore(reader IdentityReader) *PostgresStore {
	return &PostgresStore{reader: reader}
}

func (s *PostgresStore) FindMachine(ctx context.Context, machineID string) (Machine, error) {
	var machine Machine
	var workspaceID sql.NullString
	err := s.reader.queryRow(ctx,
		`SELECT "id", "ownerUserId", "workspaceId", "name", "lastSeenAt" FROM public."Machine" WHERE "id" = $1`,
		machineID,
	).Scan(&machine.ID, &machine.OwnerUserID, &workspaceID, &machine.Name, &machine.LastSeenAt)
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
	err := s.reader.queryRow(ctx,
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
	err := s.reader.queryRow(ctx,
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
	err := s.reader.queryRow(ctx,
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
	err := s.reader.queryRow(ctx,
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
	err := s.reader.queryRow(ctx,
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

// FindUserDisplayName reads the name a presence list shows.
//
// `public."User"` is identity, and §10.1 hands it to `cadre-api` -- but the transfer is of the
// *writer* generation, not of the right to read. This service still reads it, read-only, exactly as
// it reads `Machine`.
func (s *PostgresStore) FindUserDisplayName(ctx context.Context, userID string) (string, error) {
	var displayName string
	err := s.reader.queryRow(ctx,
		`SELECT "displayName" FROM public."User" WHERE "id" = $1`,
		userID,
	).Scan(&displayName)
	if errors.Is(err, sql.ErrNoRows) {
		return "", fmt.Errorf("%w: user %q", ErrNotFound, userID)
	}
	if err != nil {
		return "", fmt.Errorf("relay: reading the display name of user %q: %w", userID, err)
	}
	return displayName, nil
}

// ListWorkspacesForUser and ListSharedMachinesForUser are the two reads behind a socket's
// visibility rooms.
//
// Both are indexed by `userId` and both return O(this user's memberships) rows. `Share`'s primary
// key is `(machineId, userId)` and cannot serve a `userId`-only predicate, which is why the schema
// carries a second index on `userId` alone -- without it this read is a sequential scan on every
// socket connect, and it runs once per connection rather than once per machine.
func (s *PostgresStore) ListWorkspacesForUser(ctx context.Context, userID string) ([]string, error) {
	return s.listIDs(ctx,
		`SELECT "workspaceId" FROM public."WorkspaceMember" WHERE "userId" = $1`,
		userID, "the workspaces of user")
}

func (s *PostgresStore) ListSharedMachinesForUser(ctx context.Context, userID string) ([]string, error) {
	return s.listIDs(ctx,
		`SELECT "machineId" FROM public."Share" WHERE "userId" = $1`,
		userID, "the shared machines of user")
}

// listIDs runs a one-column read and collects it.
//
// A missing row is not ErrNotFound here and that is the difference between the two shapes in this
// file: "which workspaces is this user in" has the answer "none", while "what role does this user
// hold in that workspace" has the answer "there is no such row", and only the second is a presence
// question. An empty visibility is a user who may hear about nothing, which is a legitimate state
// and the one a brand new account is in.
func (s *PostgresStore) listIDs(ctx context.Context, query, userID, what string) ([]string, error) {
	rows, err := s.reader.query(ctx, query, userID)
	if err != nil {
		return nil, fmt.Errorf("relay: reading %s %q: %w", what, userID, err)
	}
	defer func() { _ = rows.Close() }()

	ids := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("relay: reading %s %q: %w", what, userID, err)
		}
		ids = append(ids, id)
	}
	// Checked rather than assumed: a connection dropped mid-iteration ends the loop with no rows
	// and no error from Scan, so without this a network failure reads as "this user is in no
	// workspace" -- which is a *narrower* visibility and therefore fails silently and closed.
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("relay: reading %s %q: %w", what, userID, err)
	}
	return ids, nil
}
