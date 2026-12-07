package org

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/AlayaGear/gear-cadre/services/api/internal/rolelattice"
)

/*
The role lattice: `packages/relay/src/effective-role.ts`, layer for layer.

# What is shared with internal/relay/role.go, and what is not

The *rule* is shared and lives in internal/rolelattice: the layer order, the short-circuits, the
four corners, and the share mapping. It used to be transcribed here a second time, and the reason
given for the duplication was the store -- the two packages become two binaries (spec §3), and the
relay's resolver runs against `relay.Store`, a connection-plane interface holding uplinks, fences
and rooms, none of which this service has. That objection is real and internal/rolelattice does not
meet it: nothing in that package names a store, a connection or a row, so depending on it couples
this package to an algorithm rather than to the relay. Neither service depends on the other.

The *reads* are still two sets, on purpose, and that is the whole of what is duplicated: the SQL
below, the ErrNotFound sentinel it raises, and the `FOR UPDATE` the Session twins take. What used
to defend the rule against drift was a doc comment on each side; what defends the reads now is
internal/relay/role_agreement_test.go, which asks both services the same questions over one
database and fails when the answers differ. See issue #164.

# One resolver, two connections

RoleReader is implemented by both *Repository (the read pool, which the GET routes use) and *Session
(the write transaction, which the write routes use). That is not a convenience: a write route must
decide "may this caller do this" against the same transaction that performs the write, or a
concurrent demotion commits in the gap between the check and the row. Session's reads additionally
take `FOR UPDATE` where the relay's do not -- see FindWorkspaceMember. Both are driven through the
one resolver, so the four corners cannot differ between a GET and the POST that follows it.
*/

// ShareRole is `public."Share".role`, the daemon-facing vocabulary.
//
// Two constants and a free-text column: `rolelattice.ShareToRole` is total over every string, so a
// row carrying something else is a `viewer` rather than an error.
type ShareRole string

const (
	ShareCollaborator ShareRole = "collaborator"
	ShareObserver     ShareRole = "observer"
)

// RoleScope is what a role question is asked about.
//
// `sessionId` is accepted by the TypeScript `RoleScope` and never consulted -- session-layer grants
// live on the daemon -- so it is not a field here. Adding one would advertise a layer this resolver
// does not have.
type RoleScope struct {
	WorkspaceID string
	ProjectID   string
	MachineID   string
}

// RoleReader is the read surface EffectiveRole needs, and nothing more.
//
// Deliberately narrow: a resolver that could reach the whole store would eventually grow a rule
// that reads something else, and the set of rows an authorization decision depends on would stop
// being enumerable from a type.
type RoleReader interface {
	FindShare(ctx context.Context, machineID, userID string) (ShareRole, error)
	FindMachine(ctx context.Context, machineID string) (Machine, error)
	// FindMachineRoleGrid reads one machine's stored role grid, keyed by workspace role. An
	// absent grid is an empty map and a nil error -- see rolelattice.Reader.MachineRoleGrid.
	FindMachineRoleGrid(ctx context.Context, machineID string) (map[string]string, error)
	FindProjectMember(ctx context.Context, projectID, userID string) (Role, error)
	FindWorkspaceProject(ctx context.Context, projectID string) (Project, error)
	FindWorkspaceMember(ctx context.Context, workspaceID, userID string) (Role, error)
}

// EffectiveRole resolves a user's role over a scope. Most-specific-wins; RoleNone when no layer
// grants.
//
// The rule is rolelattice.Resolve's; this is the org half of it -- the reads, and the conversion
// between this package's column vocabulary and the resolver's plain strings. See
// internal/rolelattice for the four corners, the layer order and why errors deny as errors.
func EffectiveRole(ctx context.Context, reader RoleReader, userID string, scope RoleScope) (Role, error) {
	role, err := rolelattice.Resolve(ctx, latticeReader{reader: reader}, userID, rolelattice.Scope{
		WorkspaceID: scope.WorkspaceID,
		ProjectID:   scope.ProjectID,
		MachineID:   scope.MachineID,
	})
	return Role(role), err
}

// latticeReader adapts a RoleReader to the resolver's five reads.
//
// Every method is the same three-way answer: a row, an absent row, or a failure. ErrNotFound
// becomes `found == false` with a nil error -- corner 4, "a missing row narrows nothing" -- and
// every other error travels unwrapped, so a caller can still tell "denied" from "could not tell".
// Nothing here decides anything.
type latticeReader struct{ reader RoleReader }

func (l latticeReader) Share(ctx context.Context, machineID, userID string) (string, bool, error) {
	share, err := l.reader.FindShare(ctx, machineID, userID)
	if errors.Is(err, ErrNotFound) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return string(share), true, nil
}

func (l latticeReader) Machine(ctx context.Context, machineID string) (string, string, bool, bool, bool, error) {
	machine, err := l.reader.FindMachine(ctx, machineID)
	if errors.Is(err, ErrNotFound) {
		return "", "", false, false, false, nil
	}
	if err != nil {
		return "", "", false, false, false, err
	}
	// NULL and "" are both "no workspace" to the lattice; the column distinguishes them and the
	// resolver must not, or a personal machine would be resolved against a workspace named "".
	workspaceID := ""
	if machine.WorkspaceID.Valid {
		workspaceID = machine.WorkspaceID.String
	}
	return machine.OwnerUserID, workspaceID, machine.Shared, machine.WorkspacePublic, true, nil
}

// MachineRoleGrid has no absent-row arm: a grid is a set of rows, so "no grid" is an empty map and
// GridPermission reads that as the default for every role.
func (l latticeReader) MachineRoleGrid(ctx context.Context, machineID string) (map[string]string, error) {
	return l.reader.FindMachineRoleGrid(ctx, machineID)
}

func (l latticeReader) ProjectMember(ctx context.Context, projectID, userID string) (string, bool, error) {
	role, err := l.reader.FindProjectMember(ctx, projectID, userID)
	if errors.Is(err, ErrNotFound) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	// Verbatim, `owner` included. `OrgProjectMemberRequest` is bounded by `RedeemableRole` so no
	// route can write one today, but rows predating that bound exist and the resolver must report
	// what is there.
	return string(role), true, nil
}

func (l latticeReader) ProjectWorkspace(ctx context.Context, projectID string) (string, bool, error) {
	project, err := l.reader.FindWorkspaceProject(ctx, projectID)
	if errors.Is(err, ErrNotFound) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return project.WorkspaceID, true, nil
}

func (l latticeReader) WorkspaceMember(ctx context.Context, workspaceID, userID string) (string, bool, error) {
	role, err := l.reader.FindWorkspaceMember(ctx, workspaceID, userID)
	if errors.Is(err, ErrNotFound) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return string(role), true, nil
}

// ToDaemonShareRole maps a resolved workspace role onto the daemon-facing `ShareRole` vocabulary
// for the `share` fan-out the member routes emit (#139).
//
// Fails closed to `observer`: only roles that satisfy CanWrite (`owner`, `admin`, `member`) become
// `collaborator`; `viewer`, `RoleNone`, and any unrecognised string become `observer` rather than
// escalating a typo or corrupt row into write access on a daemon. This brings the inverse mapping
// into alignment with rolelattice.ShareToRole's restrictive default.
func ToDaemonShareRole(role Role) ShareRole {
	if CanWrite(role) {
		return ShareCollaborator
	}
	return ShareObserver
}

// CanRead, CanWrite and CanManage are `effective-role.ts:50-58`.
//
// CanRead is `role !== null`, so a role outside the four-value vocabulary reads as a grant; the
// other two are membership tests against explicit sets, so the same string is refused by them. That
// asymmetry is the TypeScript's and is reachable: every `role` column is free `text`.
func CanRead(role Role) bool { return role != RoleNone }

func CanWrite(role Role) bool {
	return role == RoleOwner || role == RoleAdmin || role == RoleMember
}

func CanManage(role Role) bool { return role == RoleOwner || role == RoleAdmin }

// CanManageProject is `canManageProject` (`app.ts:262-270`): manager of the workspace **or**
// manager by an explicit project-member row.
//
// The workspace id is a parameter rather than derived from the project id inside, because every
// TypeScript call site passes the **fetched row's** `project.workspaceId` and never the path
// parameter (matrix §B.1 class 1). Taking a `Project` would look tidier and would let a caller pass
// a project it had not read; taking the id makes "which workspace" the caller's stated answer,
// which is the fact under review at each call site.
func CanManageProject(ctx context.Context, reader RoleReader, userID, projectID, workspaceID string) (bool, error) {
	workspaceRole, err := EffectiveRole(ctx, reader, userID, RoleScope{WorkspaceID: workspaceID})
	if err != nil {
		return false, err
	}
	if CanManage(workspaceRole) {
		return true, nil
	}
	projectRole, err := reader.FindProjectMember(ctx, projectID, userID)
	if errors.Is(err, ErrNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return CanManage(projectRole), nil
}

// --- the reads the lattice is built from ------------------------------------------------------

// FindShare reads an explicit machine share.
//
// ErrNotFound for an absent row rather than an empty ShareRole, because the column is free text and
// a row holding `""` is a real grant that maps to `viewer` -- the resolver must not confuse it with
// "no share at all", which falls through to ownership.
func (r *Repository) FindShare(ctx context.Context, machineID, userID string) (ShareRole, error) {
	return scanShare(r.reader.QueryRowContext(ctx,
		`SELECT "role" FROM public."Share" WHERE "machineId" = $1 AND "userId" = $2`,
		machineID, userID))
}

// FindShare reads an explicit machine share on the write transaction. No `FOR UPDATE`: a share is
// never the row a write in this package touches, only an input to the decision, and locking every
// machine share a request resolves against would serialise unrelated requests.
func (s *Session) FindShare(ctx context.Context, machineID, userID string) (ShareRole, error) {
	return scanShare(s.tx.QueryRowContext(ctx,
		`SELECT "role" FROM public."Share" WHERE "machineId" = $1 AND "userId" = $2`,
		machineID, userID))
}

const machineRoleGridQuery = `SELECT "workspaceRole", "permission" ` +
	`FROM public."MachineRolePolicy" WHERE "machineId" = $1`

// FindMachineRoleGrid reads a machine's stored role grid through the read pool.
func (r *Repository) FindMachineRoleGrid(ctx context.Context, machineID string) (map[string]string, error) {
	return scanRoleGrid(r.reader.QueryContext(ctx, machineRoleGridQuery, machineID))
}

// FindMachineRoleGrid reads a machine's stored role grid on the write transaction, for FindShare's
// reason: the member routes resolve a role and then write from it, and the grid they reasoned about
// has to be the grid the write sees.
func (s *Session) FindMachineRoleGrid(ctx context.Context, machineID string) (map[string]string, error) {
	return scanRoleGrid(s.tx.QueryContext(ctx, machineRoleGridQuery, machineID))
}

// scanRoleGrid collects the rows into a map.
//
// **No rows is an empty map and a nil error**, never ErrNotFound. A grid is a set of rows rather
// than one row, so "this machine has no stored grid" -- which is true of most machines -- is
// emptiness, and `rolelattice.GridPermission` is what turns an absent entry into the default. An
// ErrNotFound here would make the commonest case an error.
func scanRoleGrid(rows *sql.Rows, err error) (map[string]string, error) {
	if err != nil {
		return nil, fmt.Errorf("org: reading a machine's role grid: %w", err)
	}
	grid := map[string]string{}
	for rows.Next() {
		var role, permission string
		if err := rows.Scan(&role, &permission); err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("org: reading a role grid entry: %w", err)
		}
		grid[role] = permission
	}
	if err := closeRows(rows); err != nil {
		return nil, fmt.Errorf("org: reading a machine's role grid: %w", err)
	}
	return grid, nil
}

func scanShare(row interface{ Scan(...any) error }) (ShareRole, error) {
	var role ShareRole
	err := row.Scan(&role)
	if errors.Is(err, sql.ErrNoRows) {
		return "", fmt.Errorf("%w: no share", ErrNotFound)
	}
	if err != nil {
		return "", fmt.Errorf("org: reading a machine share: %w", err)
	}
	return role, nil
}

// FindMachine reads one machine through the read pool. The Session twin lives in machines.go.
func (r *Repository) FindMachine(ctx context.Context, machineID string) (Machine, error) {
	machine, err := scanMachineWithWorkspacePublic(r.reader.QueryRowContext(ctx,
		`SELECT `+prefixed("m", machineColumns)+`, COALESCE(w."visibility" = 'public', false)
		   FROM public."Machine" m
		   LEFT JOIN public."Workspace" w ON w."id" = m."workspaceId"
		  WHERE m."id" = $1`, machineID))
	if errors.Is(err, sql.ErrNoRows) {
		return Machine{}, fmt.Errorf("%w: no machine %q", ErrNotFound, machineID)
	}
	if err != nil {
		return Machine{}, fmt.Errorf("org: reading a machine: %w", err)
	}
	return machine, nil
}

// FindWorkspaceMember reads a user's role in a workspace through the read pool.
//
// The Session twin takes `FOR UPDATE` and this one cannot: the reader runs
// `default_transaction_read_only=on`. That is the right split -- the locking version exists because
// it gates a write, and a GET has no write to gate.
func (r *Repository) FindWorkspaceMember(ctx context.Context, workspaceID, userID string) (Role, error) {
	var role Role
	err := r.reader.QueryRowContext(ctx,
		`SELECT "role" FROM public."WorkspaceMember" WHERE "workspaceId" = $1 AND "userId" = $2`,
		workspaceID, userID).Scan(&role)
	if errors.Is(err, sql.ErrNoRows) {
		return RoleNone, fmt.Errorf("%w: %q is not a member of workspace %q", ErrNotFound, userID, workspaceID)
	}
	if err != nil {
		return RoleNone, fmt.Errorf("org: reading a workspace member: %w", err)
	}
	return role, nil
}

// FindProjectMember reads a user's role in a project through the read pool.
func (r *Repository) FindProjectMember(ctx context.Context, projectID, userID string) (Role, error) {
	var role Role
	err := r.reader.QueryRowContext(ctx,
		`SELECT "role" FROM public."WorkspaceProjectMember" WHERE "projectId" = $1 AND "userId" = $2`,
		projectID, userID).Scan(&role)
	if errors.Is(err, sql.ErrNoRows) {
		return RoleNone, fmt.Errorf("%w: %q is not a member of project %q", ErrNotFound, userID, projectID)
	}
	if err != nil {
		return RoleNone, fmt.Errorf("org: reading a project member: %w", err)
	}
	return role, nil
}

// --- the other reads the routes need on a write transaction ------------------------------------

// FindWorkspace reads one workspace on the write transaction.
//
// `PUT /workspaces/:id/archive-settings` computes its next state from the current row and then
// writes it; reading that row on another connection would let a concurrent update land between the
// two and be silently overwritten by a merge computed against the old values.
func (s *Session) FindWorkspace(ctx context.Context, workspaceID string) (Workspace, error) {
	workspace, err := scanWorkspace(s.tx.QueryRowContext(ctx,
		`SELECT `+workspaceColumns+` FROM public."Workspace" WHERE "id" = $1 FOR UPDATE`, workspaceID))
	if errors.Is(err, sql.ErrNoRows) {
		return Workspace{}, fmt.Errorf("%w: no workspace %q", ErrNotFound, workspaceID)
	}
	if err != nil {
		return Workspace{}, fmt.Errorf("org: reading a workspace: %w", err)
	}
	return workspace, nil
}

// ListWorkspaceMemberIDs is the audience of an `org` event: who is allowed to learn that this
// happened (matrix class 14, "the `userIds` argument of `emitOrg` is itself an authorization
// decision").
//
// Ids only. The routes that need names read the joined list instead, and an event audience that
// carried display names would be a second place a name could leak from.
func (s *Session) ListWorkspaceMemberIDs(ctx context.Context, workspaceID string) ([]string, error) {
	rows, err := s.tx.QueryContext(ctx,
		`SELECT "userId" FROM public."WorkspaceMember" WHERE "workspaceId" = $1 ORDER BY "createdAt" ASC`,
		workspaceID)
	if err != nil {
		return nil, fmt.Errorf("org: listing a workspace's member ids: %w", err)
	}
	var out []string
	for rows.Next() {
		var userID string
		if err := rows.Scan(&userID); err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("org: reading a workspace member id: %w", err)
		}
		out = append(out, userID)
	}
	if err := closeRows(rows); err != nil {
		return nil, fmt.Errorf("org: listing a workspace's member ids: %w", err)
	}
	return out, nil
}

// ListMachinesInWorkspace lists a workspace's machines on the write transaction.
//
// Two callers, and both are decisions rather than reads: `DELETE /workspaces/:id` refuses while any
// machine remains, and the member routes fan a `share` event out per machine. Running either
// through the read pool would let a machine be enrolled into the workspace between the check and
// the delete.
func (s *Session) ListMachinesInWorkspace(ctx context.Context, workspaceID string) ([]Machine, error) {
	rows, err := s.tx.QueryContext(ctx,
		`SELECT `+machineColumns+` FROM public."Machine" WHERE "workspaceId" = $1 ORDER BY "createdAt" ASC`,
		workspaceID)
	if err != nil {
		return nil, fmt.Errorf("org: listing a workspace's machines: %w", err)
	}
	var out []Machine
	for rows.Next() {
		machine, err := scanMachine(rows)
		if err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("org: reading a machine: %w", err)
		}
		out = append(out, machine)
	}
	if err := closeRows(rows); err != nil {
		return nil, fmt.Errorf("org: listing a workspace's machines: %w", err)
	}
	return out, nil
}

// DeviceKey is one live device of a user: the id a key grant for it is keyed by, and the public key
// a daemon boxes a scope key against.
//
// Deliberately a second declaration of `relay.DeviceKey` rather than an import. The two packages
// already carry two copies of the query below for the reasons on `relay.PostgresStore.FindUser`
// (the read-only handle, and the fixture seam), and orgsink is the one place that translates
// between them -- which is exactly where a drift in either would show up as a compile error.
type DeviceKey struct {
	DeviceID  string `json:"deviceId,omitempty"`
	PublicKey string `json:"publicKey"`
}

// DirectoryUser is a user as the member routes and `GET /users` see them.
//
// `Devices` is **every** live device the user holds, oldest first -- `devices where revokedAt is
// null`, with no `take 1`. It used to be the first one only, which is what `toUser`
// (`store-prisma.ts:739`) joined, and issue #180 is what that cost: `cadre login` mints a device
// keypair per machine, so a member signed in on two machines had the `share` fan-out name one key
// and their other machine could open nothing sealed from it.
//
// The member routes skip the `share` fan-out entirely when the set is empty -- so reporting none
// for a user who has a device would silently stop telling daemons about them, and reporting a
// revoked device would hand a daemon a credential that has been retired.
type DirectoryUser struct {
	ID          string
	DisplayName string
	Devices     []DeviceKey
}

// PublicKey is the oldest live device's key, or `""` when there is none -- what this type carried
// as a field before the set arrived, and what the wire's `publicKey` member still carries for a
// daemon that predates `devices`.
func (u DirectoryUser) PublicKey() string {
	if len(u.Devices) == 0 {
		return ""
	}
	return u.Devices[0].PublicKey
}

// directoryUserColumns is `relay`'s, clause for clause; see the comment there for why each one is
// load-bearing, why the ordering carries an id tiebreak, and why a row with an empty `id` or
// `publicKey` is filtered rather than served as a device nobody can encrypt for.
const directoryUserColumns = `u."id", u."displayName", COALESCE((
	SELECT json_agg(json_build_object('deviceId', d."id", 'publicKey', d."publicKey")
	                ORDER BY d."createdAt" ASC, d."id" ASC)
	  FROM public."Device" d
	 WHERE d."userId" = u."id" AND d."revokedAt" IS NULL
	   AND d."id" <> '' AND d."publicKey" <> ''), '[]')`

// scanDeviceKeys decodes that third column. A malformed value is an error rather than an empty set,
// because an empty set reads as "this person has no key" -- which makes the member routes skip
// their `share` fan-out, i.e. a decode bug would present as a silent revocation.
func scanDeviceKeys(raw []byte, userID string) ([]DeviceKey, error) {
	var devices []DeviceKey
	if err := json.Unmarshal(raw, &devices); err != nil {
		return nil, fmt.Errorf("org: reading the devices of user %q: %w", userID, err)
	}
	return devices, nil
}

// FindUserByID reads one directory user on the write transaction.
//
// `findUserById` is the target-existence check on four write routes, where a missing user is a 400.
// It runs on the write transaction because the row it proves is the row the membership will name.
func (s *Session) FindUserByID(ctx context.Context, userID string) (DirectoryUser, error) {
	var user DirectoryUser
	var devices []byte
	err := s.tx.QueryRowContext(ctx,
		`SELECT `+directoryUserColumns+` FROM public."User" u WHERE u."id" = $1`, userID).
		Scan(&user.ID, &user.DisplayName, &devices)
	if errors.Is(err, sql.ErrNoRows) {
		return DirectoryUser{}, fmt.Errorf("%w: no user %q", ErrNotFound, userID)
	}
	if err != nil {
		return DirectoryUser{}, fmt.Errorf("org: reading a user: %w", err)
	}
	if user.Devices, err = scanDeviceKeys(devices, userID); err != nil {
		return DirectoryUser{}, err
	}
	return user, nil
}

// ListUsersVisibleTo is `GET /users`: the caller, plus everyone who shares a workspace with them.
//
// # This is the whole of that route's authorization
//
// §C-6 of the authorization matrix describes `listUsers`, which returned **every** user on the
// relay to any principal, and calls it suspected unfinished tenancy work. The relay has since
// narrowed it to `listUsersVisibleTo` (`store-prisma.ts:728`), and porting the older method would
// republish the directory that narrowing removed -- the failure being that a Go port looks
// finished while serving the pre-fix behaviour.
//
// One statement, with the caller's workspaces as a subquery rather than a round trip: the
// membership join *is* the filter, so a version that listed users and filtered in Go would be one
// forgotten `continue` away from the old behaviour.
func (r *Repository) ListUsersVisibleTo(ctx context.Context, userID string) ([]DirectoryUser, error) {
	rows, err := r.reader.QueryContext(ctx,
		`SELECT `+directoryUserColumns+`
		   FROM public."User" u
		  WHERE u."id" = $1
		     OR EXISTS (
		          SELECT 1
		            FROM public."WorkspaceMember" theirs
		            JOIN public."WorkspaceMember" mine
		              ON mine."workspaceId" = theirs."workspaceId" AND mine."userId" = $1
		           WHERE theirs."userId" = u."id")
		  ORDER BY u."createdAt" ASC`, userID)
	if err != nil {
		return nil, fmt.Errorf("org: listing the users visible to a caller: %w", err)
	}
	var out []DirectoryUser
	for rows.Next() {
		var user DirectoryUser
		var devices []byte
		if err := rows.Scan(&user.ID, &user.DisplayName, &devices); err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("org: reading a user: %w", err)
		}
		if user.Devices, err = scanDeviceKeys(devices, user.ID); err != nil {
			_ = rows.Close()
			return nil, err
		}
		out = append(out, user)
	}
	if err := closeRows(rows); err != nil {
		return nil, fmt.Errorf("org: listing the users visible to a caller: %w", err)
	}
	return out, nil
}
