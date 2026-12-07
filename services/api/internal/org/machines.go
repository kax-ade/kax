package org

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/AlayaGear/gear-cadre/services/api/internal/cuid"
)

// The org half of `public."Machine"`: enrolment, workspace assignment and the liveness stamp.
//
// The *connection* half -- the fence columns, the registry, `computeMachineShares` -- stays with
// internal/relay, which spec §3 puts in the other binary. What is here is what the org routes
// write (`POST /enroll/machine`) and what they read to answer "which machines are in this
// workspace".

// ErrPublicKeyInUse reports that `Machine_publicKey_key` refused the insert: some other machine
// already holds that identity.
//
// A named sentinel rather than a raw 23505 because the route answers it deliberately --
// `409 KEY_ALREADY_ENROLLED` -- and because the existence check the handler does first cannot
// close the concurrent case. Two enrolments of one public key arriving together both see no
// machine; the constraint is what stops the second from creating a duplicate identity, and this is
// how that arrives at the route as the answer it already promises rather than as a 500.
var ErrPublicKeyInUse = errors.New("org: that machine public key is already enrolled")

// Machine is the org view of a machine row.
//
// Not internal/relay's Machine: that type carries the five columns the room lattice reads and
// deliberately omits the fence columns. This one carries what the org routes serve. The two live
// in packages that become two binaries, and a shared struct would have to be the union of both
// needs -- which is how the fence columns end up somewhere a decision can be made against the dead
// copy (see relay.Machine's doc).
type Machine struct {
	ID        string
	PublicKey string
	Name      string
	// OwnerUserID is the enroller, or the auth key's creator when a machine was enrolled by an
	// unauthenticated caller holding a key.
	OwnerUserID string
	// WorkspaceID is NULL for a personal machine shared directly, which the lattice must not
	// confuse with membership of a workspace named "".
	//
	// That NULL is a supported, first-class state, not a legacy shape awaiting migration (#139 §0,
	// decided by the repo owner 2026-08-18). A workspace-less machine is the personal-machine case:
	// what a solo user has before creating any workspace, and what sharing a laptop with a
	// colleague directly means. Migrating it away would need an implicit personal workspace per
	// user. While it is NULL, rolelattice's machine layer skips its workspace arm (unless the
	// caller names a workspace), so ownership and the explicit share decide alone.
	WorkspaceID sql.NullString
	CreatedAt   time.Time
	LastSeenAt  time.Time
	// Shared is the sharing switch: whether this machine is on offer to anybody but its owner.
	//
	// A precondition for the role lattice rather than a term of it -- see
	// `rolelattice.Resolve`'s machine layer, which returns None for every other user while this is
	// false, before it reads the grid, the share or the membership. False for a machine that has
	// never been switched on, which after `00011_machine_sharing.sql` is every machine.
	Shared bool
	// WorkspacePublic is whether this machine's workspace currently has `visibility = 'public'`
	// (#999 §1). Populated by FindMachine (via LEFT JOIN) for the role lattice's composition guard.
	WorkspacePublic bool
}

// MachineForUser is a machine plus **the three inputs the role lattice needs**, joined.
//
// `GET /machines` calls `effectiveRole` once per machine (`app.ts:1596`), which spec §8 names as
// an N+1 the port must not inherit. Each of those calls is up to three reads: the explicit share,
// the machine row, the workspace membership. One join supplies all of them for every machine at
// once, and the caller collapses them with the lattice's own rules.
//
// The collapse is deliberately **not** done here. The lattice's ordering -- ownership is checked
// before the share, a `denied` share short-circuits, an unrecognised share role maps to `viewer` --
// is authorization policy and belongs in the one place that implements it (internal/rolelattice),
// not in a second copy inside a store.
// What this type promises is only that the ownership, share and membership inputs need no further
// reads. The per-machine role grid the lattice also consults is not joined here.
type MachineForUser struct {
	Machine Machine
	// Owned is `machine.ownerUserId === user.id`.
	Owned bool
	// ShareRole is the explicit `public."Share"` row for this user, if any. Free text in the
	// schema, so it is carried as read rather than as a Role.
	ShareRole sql.NullString
	// WorkspaceRole is the user's role in the machine's workspace, if the machine is in one and
	// the user is a member.
	WorkspaceRole sql.NullString
}

// NewMachine is one machine to enrol. An empty WorkspaceID stores NULL.
type NewMachine struct {
	PublicKey   string
	Name        string
	OwnerUserID string
	WorkspaceID string
}

const machineColumns = `"id", "publicKey", "name", "ownerUserId", "workspaceId", "createdAt", "lastSeenAt", "shared"`

func scanMachineWithWorkspacePublic(row interface{ Scan(...any) error }) (Machine, error) {
	var machine Machine
	err := row.Scan(&machine.ID, &machine.PublicKey, &machine.Name, &machine.OwnerUserID,
		&machine.WorkspaceID, &machine.CreatedAt, &machine.LastSeenAt, &machine.Shared,
		&machine.WorkspacePublic)
	return machine, err
}

func scanMachine(row interface{ Scan(...any) error }) (Machine, error) {
	var machine Machine
	err := row.Scan(&machine.ID, &machine.PublicKey, &machine.Name, &machine.OwnerUserID,
		&machine.WorkspaceID, &machine.CreatedAt, &machine.LastSeenAt, &machine.Shared)
	return machine, err
}

// --- reads ----------------------------------------------------------------------------------

// ListMachines lists every machine on the relay, oldest first.
//
// Unscoped, matching `store-prisma.ts:1019`. The scoping is the caller's: `GET /machines` was
// narrowed in the relay precisely because an unfiltered list "leaks the names and liveness of
// other tenants' hosts to anybody who can log in" (`app.ts:1587`), and ListMachinesForUser is the
// method that route should use. This one stays for the admin paths that genuinely want all of it.
func (r *Repository) ListMachines(ctx context.Context) ([]Machine, error) {
	return r.listMachines(ctx,
		`SELECT `+machineColumns+` FROM public."Machine" ORDER BY "createdAt" ASC`)
}

// ListMachinesInWorkspace lists the machines assigned to one workspace, oldest first.
func (r *Repository) ListMachinesInWorkspace(ctx context.Context, workspaceID string) ([]Machine, error) {
	return r.listMachines(ctx,
		`SELECT `+machineColumns+` FROM public."Machine"
		  WHERE "workspaceId" = $1 ORDER BY "createdAt" ASC`, workspaceID)
}

func (r *Repository) listMachines(ctx context.Context, statement string, args ...any) ([]Machine, error) {
	rows, err := r.reader.QueryContext(ctx, statement, args...)
	if err != nil {
		return nil, fmt.Errorf("org: listing machines: %w", err)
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
		return nil, fmt.Errorf("org: listing machines: %w", err)
	}
	return out, nil
}

// ListMachinesForUser lists the machines a user has any relationship with, each carrying the role
// inputs, in **one** query.
//
// The three relationships are the lattice's own: owned, explicitly shared, or in a workspace the
// user belongs to. The `WHERE` is the disjunction of the three, so the row-level filtering §4.9 of
// the authorization matrix calls a per-row predicate is expressed as a predicate rather than as a
// loop -- and a machine the caller has no relationship with never leaves the database.
//
// See MachineForUser for why the roles are returned raw rather than collapsed here.
func (r *Repository) ListMachinesForUser(ctx context.Context, userID string) ([]MachineForUser, error) {
	rows, err := r.reader.QueryContext(ctx,
		`SELECT `+prefixed("m", machineColumns)+`, s."role", w."role"
		   FROM public."Machine" m
		   LEFT JOIN public."Share" s
		     ON s."machineId" = m."id" AND s."userId" = $1
		   LEFT JOIN public."WorkspaceMember" w
		     ON w."workspaceId" = m."workspaceId" AND w."userId" = $1
		  WHERE m."ownerUserId" = $1
		     OR (m."shared" AND (s."userId" IS NOT NULL OR w."userId" IS NOT NULL))
		  ORDER BY m."createdAt" ASC`, userID)
	if err != nil {
		return nil, fmt.Errorf("org: listing a user's machines: %w", err)
	}
	var out []MachineForUser
	for rows.Next() {
		var row MachineForUser
		if err := rows.Scan(&row.Machine.ID, &row.Machine.PublicKey, &row.Machine.Name,
			&row.Machine.OwnerUserID, &row.Machine.WorkspaceID, &row.Machine.CreatedAt,
			&row.Machine.LastSeenAt, &row.Machine.Shared, &row.ShareRole,
			&row.WorkspaceRole); err != nil {
			_ = rows.Close()
			return nil, fmt.Errorf("org: reading a machine: %w", err)
		}
		row.Owned = row.Machine.OwnerUserID == userID
		out = append(out, row)
	}
	if err := closeRows(rows); err != nil {
		return nil, fmt.Errorf("org: listing a user's machines: %w", err)
	}
	return out, nil
}

// There is deliberately no unscoped user-directory read on this type.
//
// A `ListUsers` returning every row of `public."User"` used to live here, transcribed from
// `store-prisma.ts:721` with a comment saying that porting `GET /users` unchanged was a decision
// (spec §9, issue #104 item 1) and that narrowing it would break the member picker. Issue #104
// item 1 has since been decided the other way -- narrow the directory to the users the caller
// shares a workspace with, and refuse machine principals -- and ListUsersVisibleTo (lattice.go) is
// what the route reads. The method had no route consumer left, so what remained was an unscoped
// whole-relay directory read sitting on the read-only Repository with a doc comment asserting it
// was the shipped behaviour of `GET /users`. That is the leak in latent form plus documentation
// pointing the next porter at it, and one mistaken call site away from being the leak itself.
//
// TestRepositoryExposesNoWriteMethods (org_test.go) enumerates this type's exported methods
// exhaustively, so a re-added `ListUsers` -- or any other new exported read -- fails as an
// undeclared method until somebody writes its name into that list. That is a **tripwire, not a
// proof**: it cannot tell a scoped read from an unscoped one, and a method added together with its
// allowlist entry passes. What it buys is that re-publishing the directory cannot happen without
// a diff a reviewer has to approve, which is precisely the failure mode issue #104 exists to
// prevent -- a decision made by transcription and recorded nowhere.

// --- writes ---------------------------------------------------------------------------------

// CreateMachine enrols a machine.
//
// `lastSeenAt` is stamped explicitly rather than left to the column default, matching
// `store-prisma.ts:937`'s `lastSeenAt: new Date()`. The two happen to agree today; the column's
// default is a schema fact this service does not own, and liveness is not a field to leave to one.
//
// A public key already held by another machine arrives as ErrPublicKeyInUse -- see there for why
// the handler's existence check does not make that unreachable.
func (s *Session) CreateMachine(ctx context.Context, machine NewMachine) (Machine, error) {
	id, err := cuid.New()
	if err != nil {
		return Machine{}, fmt.Errorf("org: minting a machine id: %w", err)
	}
	var workspaceID any
	if machine.WorkspaceID != "" {
		workspaceID = machine.WorkspaceID
	}
	// `ON CONFLICT DO NOTHING` rather than letting the constraint fire, for the reason
	// accounts.CreateDevice sets out at length: a raised 23505 aborts the transaction, so nothing
	// further can be read on it and the caller loses the option of deciding what to do. Here the
	// transaction also carries the auth key's claimed use, and the route needs it to roll back
	// cleanly rather than to be unusable.
	created, err := scanMachine(s.tx.QueryRowContext(ctx,
		`INSERT INTO public."Machine" ("id", "publicKey", "name", "ownerUserId", "workspaceId", "lastSeenAt")
		 VALUES ($1, $2, $3, $4, $5, $6)
		 ON CONFLICT ("publicKey") DO NOTHING
		 RETURNING `+machineColumns,
		id, machine.PublicKey, machine.Name, machine.OwnerUserID, workspaceID, time.Now().UTC()))
	if errors.Is(err, sql.ErrNoRows) {
		return Machine{}, ErrPublicKeyInUse
	}
	if err != nil {
		// Defence in depth: if the conflict target is ever narrowed, a raised violation still
		// arrives as the answer the route promises rather than as a 500.
		if isUniqueViolation(err, "Machine_publicKey_key") {
			return Machine{}, ErrPublicKeyInUse
		}
		// #871: the key is a device's (migration 00017's trigger). Answered as the same collision:
		// a key that is somebody's device cannot also be a machine.
		if isUniqueViolation(err, "principal_public_key_disjoint") {
			return Machine{}, ErrPublicKeyInUse
		}
		return Machine{}, fmt.Errorf("org: enrolling a machine: %w", err)
	}
	return created, nil
}

// SetMachineWorkspace moves a machine into a workspace, reporting ErrNotFound when there is no
// such machine.
func (s *Session) SetMachineWorkspace(ctx context.Context, machineID, workspaceID string) (Machine, error) {
	machine, err := scanMachine(s.tx.QueryRowContext(ctx,
		`UPDATE public."Machine" SET "workspaceId" = $2 WHERE "id" = $1
		 RETURNING `+machineColumns, machineID, workspaceID))
	if errors.Is(err, sql.ErrNoRows) {
		return Machine{}, fmt.Errorf("%w: no machine %q", ErrNotFound, machineID)
	}
	if err != nil {
		return Machine{}, fmt.Errorf("org: setting a machine's workspace: %w", err)
	}
	return machine, nil
}

// TouchMachine advances a machine's liveness stamp.
//
// **Reports nothing for a machine that does not exist**, matching `store-prisma.ts:1012`'s
// `updateMany` and its `Promise<void>`. Deliberate rather than an omission: this is called on
// every uplink connect and disconnect, the machine may have been deleted mid-flight, and turning a
// heartbeat for a departed machine into an error would put a failure on a path whose only job is
// to record that something was alive.
//
// `.UTC()` before binding, like every other instant this package writes: the column is
// `timestamp(3) without time zone` holding UTC, and a process in another zone would otherwise
// write local wall-clock time into a field every reader treats as UTC -- which for a liveness
// stamp shows up as a machine that has been "online" for nine hours.
func (s *Session) TouchMachine(ctx context.Context, machineID string, at time.Time) error {
	if _, err := s.tx.ExecContext(ctx,
		`UPDATE public."Machine" SET "lastSeenAt" = $2 WHERE "id" = $1`,
		machineID, at.UTC()); err != nil {
		return fmt.Errorf("org: stamping a machine's last-seen time: %w", err)
	}
	return nil
}

// FindMachine reads one machine **on the write transaction**.
//
// A gating read: `POST /projects/:id/checkouts` and `POST /machines/:id/key-grants` both decide
// against a machine's workspace, and CreateCheckout's containment is only atomic if the row the
// caller reasoned about is the row the write sees.
func (s *Session) FindMachine(ctx context.Context, machineID string) (Machine, error) {
	machine, err := scanMachineWithWorkspacePublic(s.tx.QueryRowContext(ctx,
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

// FindMachineByPublicKey reads one machine by its public key **on the write transaction**.
//
// The enrolment route's 409 check. On the write transaction because it and the insert are one
// decision: reading it elsewhere leaves a window in which another enrolment lands between the
// check and the write, which is the case ErrPublicKeyInUse exists to answer.
func (s *Session) FindMachineByPublicKey(ctx context.Context, publicKey string) (Machine, error) {
	machine, err := scanMachine(s.tx.QueryRowContext(ctx,
		`SELECT `+machineColumns+` FROM public."Machine" WHERE "publicKey" = $1`, publicKey))
	if errors.Is(err, sql.ErrNoRows) {
		return Machine{}, fmt.Errorf("%w: no machine with that public key", ErrNotFound)
	}
	if err != nil {
		return Machine{}, fmt.Errorf("org: reading a machine by public key: %w", err)
	}
	return machine, nil
}

// isUniqueViolation reports whether an error is SQLSTATE 23505 on a named constraint.
//
// The constraint name is checked, not just the SQLSTATE, for the reason internal/accounts gives:
// mapping every 23505 on a table onto one route-level answer is how an unrelated constraint starts
// reporting "that key is already enrolled".
func isUniqueViolation(err error, constraint string) bool {
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) {
		return false
	}
	return pgErr.Code == "23505" && pgErr.ConstraintName == constraint
}
