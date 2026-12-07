package relay

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/AlayaGear/gear-cadre/services/api/internal/db"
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
	var workspaceID, nameOverride sql.NullString
	// The trust mode comes from a LEFT JOIN, so a machine with no workspace (or one whose row is
	// gone) reads as *not* trusted -- the relay holds keys only where a workspace says it may.
	err := s.reader.queryRow(ctx,
		`SELECT m."id", m."ownerUserId", m."workspaceId", m."name", m."nameOverride", m."lastSeenAt",
		        m."shared", COALESCE(w."trustMode" = 'trusted', false), COALESCE(w."visibility" = 'public', false),
		        m."publicKey"
		   FROM public."Machine" m
		   LEFT JOIN public."Workspace" w ON w."id" = m."workspaceId"
		  WHERE m."id" = $1`,
		machineID,
	).Scan(&machine.ID, &machine.OwnerUserID, &workspaceID, &machine.Name, &nameOverride,
		&machine.LastSeenAt, &machine.Shared, &machine.WorkspaceTrusted, &machine.WorkspacePublic,
		&machine.PublicKey)
	if errors.Is(err, sql.ErrNoRows) {
		return Machine{}, fmt.Errorf("%w: machine %q", ErrNotFound, machineID)
	}
	if err != nil {
		return Machine{}, fmt.Errorf("relay: reading machine %q: %w", machineID, err)
	}
	machine.WorkspaceID = workspaceID.String
	machine.NameOverride = nameOverride.String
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
	// rolelattice.ShareToRole is where the mapping lives. Normalising here would put the rule in two
	// places.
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

// FindUserIdentity reads the name and the avatar token a presence roster renders together.
//
// Read-only on `public."User"`, like FindUserDisplayName above and for the same reason: §10.1 hands
// this service the right to read that table and gives its *writes* to `cadre-api`, which is where
// `PUT /auth/avatar` lives. So the avatar version arrives here as a column somebody else set.
//
// A missing `avatarVersion` is `""` rather than an error -- most people have no picture, and the
// roster renders their initials. `sql.NullString` rather than scanning into a string, because the
// column is nullable and a driver handed a NULL for a `*string` target is an error, not an empty
// value.
func (s *PostgresStore) FindUserIdentity(ctx context.Context, userID string) (UserIdentity, error) {
	var displayName string
	var avatarVersion sql.NullString
	err := s.reader.queryRow(ctx,
		`SELECT "displayName", "avatarVersion" FROM public."User" WHERE "id" = $1`,
		userID,
	).Scan(&displayName, &avatarVersion)
	if errors.Is(err, sql.ErrNoRows) {
		return UserIdentity{}, fmt.Errorf("%w: user %q", ErrNotFound, userID)
	}
	if err != nil {
		return UserIdentity{}, fmt.Errorf("relay: reading the identity of user %q: %w", userID, err)
	}
	return UserIdentity{DisplayName: displayName, AvatarVersion: avatarVersion.String}, nil
}

// directoryUserColumns joins a user to **every** live device they hold, oldest first.
//
// It was `ORDER BY "createdAt" ASC LIMIT 1` -- `toUser`'s Prisma `include` (`store-prisma.ts:739`),
// the oldest live device and nothing else. Issue #180 is what the `LIMIT 1` cost: `cadre login`
// mints a fresh device keypair per machine, so a user signed in twice had every grant sealed to
// their first machine and the second could open none of them, silently. The clause that is *not*
// dropped is `revokedAt IS NULL`: publishing a retired device's key hands a daemon a credential
// that was deliberately taken away, and unlike the ordering that is a security property rather
// than a determinism one.
//
// The ordering is `createdAt ASC, id ASC` rather than `createdAt ASC` alone. Two devices enrolled
// in the same millisecond -- `timestamp(3)`, so that is a real collision, not a theoretical one --
// would otherwise come back in whatever order the plan chose, and the share sweep diffs the whole
// value: an unstable order would announce a change on every tick forever.
//
// Aggregated in SQL rather than read with a second query per user, because `ListUsersVisibleTo`'s
// shape is a directory of everyone the caller shares a workspace with; a per-row round trip there
// is an N+1 on the busiest read in the org plane.
//
// COALESCE to `[]` rather than scanning a NULL, because "no live device" and "a user with an empty
// device set" are the same state to every caller here -- both mean this person cannot be encrypted
// for -- and one spelling of that is easier to keep right than two.
//
// # The two `<> ''` clauses replace a guard the old shape had for free
//
// `Device.publicKey` and `Device.id` are `NOT NULL` and neither has a non-empty check, so `”` is a
// legal row. The `LIMIT 1` version COALESCEd the *scalar*, and every caller then tested
// `publicKey == ""` -- so an empty-keyed device read as "this person has no key" and was dropped.
// Testing `len(Devices) > 0` instead would have let such a row through as a *present* device with
// an empty key, which is a 200 on `/owner` carrying `publicKey: ""` against a
// `z.string().min(1)` schema, and a `share` frame naming somebody no daemon can encrypt for. Not
// reachable through the routes today (`POST /auth/devices` refuses an empty key, and so does the
// device-code approval), and filtered anyway, because the old code did not depend on that and this
// should not either. Raised by an independent review.
//
// `json_strip_nulls` is what keeps an *uncertified* device distinguishable from one carrying a
// certificate that is literally `null`. Without it `json_build_object` emits `"cert": null`, which
// decodes into a `json.RawMessage` holding the four bytes `null` -- non-empty, so `omitempty` keeps
// it, and the wire then carries `"cert": null` against a schema that types the field optional. The
// stripped form omits the key, which is what "this device has no certificate" is supposed to look
// like. Every other key in the object is NOT NULL and filtered non-empty, so nothing else can be
// removed by it.
//
// `d."cert"::json` rather than the raw text: the column stores the canonical JSON body verbatim, and
// without the cast it would be embedded as a *string* containing JSON. A verifier would then have to
// know to unquote it before hashing, which is exactly the kind of asymmetry that makes every
// signature in the fleet fail for a reason nobody can see.
// An empty `id` is filtered for a second reason: `""` is the *legacy* `granteeDeviceId`, so a
// device advertised under it would put its grant on the row every pre-#180 grant already occupies.
const directoryUserColumns = `u."id", u."displayName", COALESCE(u."recoveryPublicKey", ''), COALESCE((
	SELECT json_strip_nulls(json_agg(json_build_object(
	                  'deviceId', d."id", 'publicKey', d."publicKey",
	                  'cert', d."cert"::json, 'sig', d."certSig")
	                ORDER BY d."createdAt" ASC, d."id" ASC))
	  FROM public."Device" d
	 WHERE d."userId" = u."id" AND d."revokedAt" IS NULL
	   AND d."id" <> '' AND d."publicKey" <> ''), '[]')`

// scanDeviceKeys decodes what directoryUserColumns' last column carries.
//
// A decode failure is an error rather than an empty set, and that is the whole reason this is a
// function. `[]` reads to every caller as "this person has no key", which is a *revocation*: the
// share fan-out drops them and the sweep announces `share.revoked` to every daemon that knew them.
// Turning malformed JSON into that would revoke a live user because a driver changed how it hands
// back a `json` column.
func scanDeviceKeys(raw []byte, userID string) ([]DeviceKey, error) {
	var devices []DeviceKey
	if err := json.Unmarshal(raw, &devices); err != nil {
		return nil, fmt.Errorf("relay: reading the devices of user %q: %w", userID, err)
	}
	return devices, nil
}

// FindUser reads the directory row a derived share carries.
//
// # This SQL exists twice in the module, and that is a decision
//
// `org.Repository` (internal/org/lattice.go) carries the same join under the same name for
// `cadre-api`'s member routes, and reusing it here was considered first. It is not reused, for two
// reasons that are both about this package's own guarantees rather than about effort:
//
//  1. **The handle.** dbhandles.go's second enforcement layer is that this store holds an
//     IdentityReader -- a type with `queryRow` and `query` and no way back to the `*sql.DB`, so a
//     write from the lattice path is a compile error. `org.Repository` holds the pool. Delegating to
//     it would put a `*sql.DB` back inside PostgresStore and reduce that guarantee to code review.
//  2. **The seam.** Every method here is on the Store interface, which FixtureStore implements so a
//     relay can be started against a document (see fixture_store.go for why the conformance oracle
//     needs that). A method that reached into another package's repository could not be answered by
//     a fixture without that fixture growing a database.
//
// What is duplicated is a *query*. What is deliberately not duplicated is any *policy*: the
// precedence rules live in EffectiveRole and computeMachineShares, once each. A drifting SELECT
// shows up as a wrong key; a drifting lattice shows up as a privilege hole, and only the second is
// worth paying an architectural cost to prevent.
func (s *PostgresStore) FindUser(ctx context.Context, userID string) (User, error) {
	var user User
	var devices []byte
	err := s.reader.queryRow(ctx,
		`SELECT `+directoryUserColumns+` FROM public."User" u WHERE u."id" = $1`,
		userID,
	).Scan(&user.ID, &user.DisplayName, &user.RootPublicKey, &devices)
	if errors.Is(err, sql.ErrNoRows) {
		return User{}, fmt.Errorf("%w: user %q", ErrNotFound, userID)
	}
	if err != nil {
		return User{}, fmt.Errorf("relay: reading user %q: %w", userID, err)
	}
	if user.Devices, err = scanDeviceKeys(devices, userID); err != nil {
		return User{}, err
	}
	return user, nil
}

// ListShares reads a machine's explicit share rows.
//
// The role is scanned as free text and converted without validation, matching FindShare: the column
// has no check constraint, and normalising here would put the mapping in a second place.
func (s *PostgresStore) ListShares(ctx context.Context, machineID string) ([]Share, error) {
	rows, err := s.reader.query(ctx,
		`SELECT "userId", "role" FROM public."Share" WHERE "machineId" = $1 ORDER BY "userId" ASC`,
		machineID)
	if err != nil {
		return nil, fmt.Errorf("relay: listing the shares on machine %q: %w", machineID, err)
	}
	defer func() { _ = rows.Close() }()

	shares := []Share{}
	for rows.Next() {
		var share Share
		var role string
		if err := rows.Scan(&share.UserID, &role); err != nil {
			return nil, fmt.Errorf("relay: reading a share on machine %q: %w", machineID, err)
		}
		share.Role = ShareRole(role)
		shares = append(shares, share)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("relay: listing the shares on machine %q: %w", machineID, err)
	}
	return shares, nil
}

// MachineRoleGrid reads a machine's stored role grid.
//
// No rows is an empty map and a nil error, not ErrNotFound: most machines have never had a grid
// written, and `rolelattice.GridPermission` is what turns an absent entry into the default. Both
// columns are scanned as free text and converted nowhere -- the CHECK constraints on the table make
// a bad value unreachable through this database, and the readers stay total anyway for the one this
// process did not write.
func (s *PostgresStore) MachineRoleGrid(ctx context.Context, machineID string) (map[string]string, error) {
	rows, err := s.reader.query(ctx,
		`SELECT "workspaceRole", "permission" FROM public."MachineRolePolicy" WHERE "machineId" = $1`,
		machineID)
	if err != nil {
		return nil, fmt.Errorf("relay: reading the role grid of machine %q: %w", machineID, err)
	}
	defer func() { _ = rows.Close() }()

	grid := map[string]string{}
	for rows.Next() {
		var role, permission string
		if err := rows.Scan(&role, &permission); err != nil {
			return nil, fmt.Errorf("relay: reading a role grid entry of machine %q: %w", machineID, err)
		}
		grid[role] = permission
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("relay: reading the role grid of machine %q: %w", machineID, err)
	}
	return grid, nil
}

// ListWorkspaceMembers reads a workspace's membership rows.
//
// Ordered by `createdAt` to match `listWorkspaceMembers` (`store-prisma.ts:1802`) and org's own
// listing, so the derived share set has a stable order and a diff of two sweeps compares like with
// like.
func (s *PostgresStore) ListWorkspaceMembers(ctx context.Context, workspaceID string) ([]WorkspaceMember, error) {
	rows, err := s.reader.query(ctx,
		`SELECT "userId", "role" FROM public."WorkspaceMember" WHERE "workspaceId" = $1
		  ORDER BY "createdAt" ASC`, workspaceID)
	if err != nil {
		return nil, fmt.Errorf("relay: listing the members of workspace %q: %w", workspaceID, err)
	}
	defer func() { _ = rows.Close() }()

	members := []WorkspaceMember{}
	for rows.Next() {
		var member WorkspaceMember
		var role string
		if err := rows.Scan(&member.UserID, &role); err != nil {
			return nil, fmt.Errorf("relay: reading a member of workspace %q: %w", workspaceID, err)
		}
		member.Role = Role(role)
		members = append(members, member)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("relay: listing the members of workspace %q: %w", workspaceID, err)
	}
	return members, nil
}

// ListMachinesForUser is `GET /machines`' whole authorization, expressed as a predicate.
//
// See the Store interface for why the disjunction is the filter rather than a prelude to one.
//
// # The sharing switch is a *term of the predicate*, not a filter over its result
//
// `m."shared"` guards the share and workspace legs and deliberately not the ownership one: an owner
// sees their own machine whether or not it is on offer to anybody else, and they are the only person
// who can turn it on. Written as `m."shared" AND (share OR membership)` rather than as a trailing
// `AND (owner OR shared)` because the two are different answers in the case that matters -- a
// machine somebody was granted access to and whose owner has since switched sharing off must not
// come back at all. A row that came back with `permission: none` beside it is a machine the roster
// still draws, which is the picture the switch exists to remove.
func (s *PostgresStore) ListMachinesForUser(ctx context.Context, userID string) ([]Machine, error) {
	rows, err := s.reader.query(ctx,
		`SELECT m."id", m."ownerUserId", m."workspaceId", m."name", m."nameOverride", m."lastSeenAt", m."shared",
		        COALESCE(ws."visibility" = 'public', false)
		   FROM public."Machine" m
		   LEFT JOIN public."Workspace" ws
		     ON ws."id" = m."workspaceId"
		   LEFT JOIN public."Share" s
		     ON s."machineId" = m."id" AND s."userId" = $1
		   LEFT JOIN public."WorkspaceMember" w
		     ON w."workspaceId" = m."workspaceId" AND w."userId" = $1
		 WHERE m."ownerUserId" = $1
		     OR (m."shared" AND (s."userId" IS NOT NULL AND s."role" <> 'denied' OR w."userId" IS NOT NULL))
		  ORDER BY m."createdAt" ASC`, userID)
	if err != nil {
		return nil, fmt.Errorf("relay: listing the machines of user %q: %w", userID, err)
	}
	defer func() { _ = rows.Close() }()

	machines := []Machine{}
	for rows.Next() {
		var machine Machine
		var workspaceID, nameOverride sql.NullString
		if err := rows.Scan(&machine.ID, &machine.OwnerUserID, &workspaceID,
			&machine.Name, &nameOverride, &machine.LastSeenAt, &machine.Shared,
			&machine.WorkspacePublic); err != nil {
			return nil, fmt.Errorf("relay: reading a machine of user %q: %w", userID, err)
		}
		machine.WorkspaceID = workspaceID.String
		machine.NameOverride = nameOverride.String
		machines = append(machines, machine)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("relay: listing the machines of user %q: %w", userID, err)
	}
	return machines, nil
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

// MentionsForUser reads everything one user is owed an answer to, across every machine.
//
// No rows is an empty slice and a nil error, not ErrNotFound: "you are owed nothing" is the normal
// state of this table for most people, and it is emptiness rather than a missing presence.
//
// Ordered so a client renders a stable list: a badge count needs no order, but the inbox this feeds
// next does, and an unordered read would reshuffle it on every reconnect.
func (s *PostgresStore) MentionsForUser(ctx context.Context, userID string) ([]MentionRow, error) {
	rows, err := s.reader.query(ctx,
		`SELECT "machineId", "sessionId", count, COALESCE("lastFromUserId", '')
		   FROM public."Mention"
		  WHERE "userId" = $1
		  ORDER BY "lastAt" DESC NULLS LAST, "sessionId"`,
		userID)
	if err != nil {
		return nil, fmt.Errorf("relay: reading the mentions of user %q: %w", userID, err)
	}
	defer func() { _ = rows.Close() }()

	out := []MentionRow{}
	for rows.Next() {
		row := MentionRow{UserID: userID}
		if err := rows.Scan(&row.MachineID, &row.SessionID, &row.Count, &row.From); err != nil {
			return nil, fmt.Errorf("relay: reading a mention of user %q: %w", userID, err)
		}
		out = append(out, row)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("relay: reading the mentions of user %q: %w", userID, err)
	}
	return out, nil
}

// MentionsForMachine reads one machine's mention counts, by session then user.
//
// The seed a reconnecting uplink is sent. Empty maps rather than ErrNotFound for the same reason
// MentionsForUser returns an empty slice: a machine nobody has been mentioned on is the common case.
func (s *PostgresStore) MentionsForMachine(ctx context.Context, machineID string) (map[string]map[string]int, error) {
	rows, err := s.reader.query(ctx,
		`SELECT "sessionId", "userId", count FROM public."Mention" WHERE "machineId" = $1`,
		machineID)
	if err != nil {
		return nil, fmt.Errorf("relay: reading the mentions of machine %q: %w", machineID, err)
	}
	defer func() { _ = rows.Close() }()

	out := map[string]map[string]int{}
	for rows.Next() {
		var sessionID, userID string
		var count int
		if err := rows.Scan(&sessionID, &userID, &count); err != nil {
			return nil, fmt.Errorf("relay: reading a mention of machine %q: %w", machineID, err)
		}
		session, ok := out[sessionID]
		if !ok {
			session = map[string]int{}
			out[sessionID] = session
		}
		session[userID] = count
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("relay: reading the mentions of machine %q: %w", machineID, err)
	}
	return out, nil
}

// ReadShareManifest reads the owner-signed share-list manifest stored for one machine, returning
// `(nil, nil)` when none has been stored yet (issues #941, #981).
func (s *PostgresStore) ReadShareManifest(ctx context.Context, machineID string) (*SignedShareManifest, error) {
	var manifestJSON, sig string
	err := s.reader.queryRow(ctx,
		`SELECT "manifestJson", "signature" FROM public."MachineShareManifest" WHERE "machineId" = $1`,
		machineID,
	).Scan(&manifestJSON, &sig)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("relay: reading the share manifest of machine %q: %w", machineID, err)
	}
	var body ShareManifestBody
	if err := json.Unmarshal([]byte(manifestJSON), &body); err != nil {
		return nil, fmt.Errorf("relay: decoding the share manifest of machine %q: %w", machineID, err)
	}
	if body.Entries == nil {
		body.Entries = []ShareManifestEntry{}
	}
	return &SignedShareManifest{Manifest: body, Sig: sig}, nil
}
