package relay

import (
	"context"
	"errors"
	"time"
)

// ErrNotFound is "no such row". Distinct from a query failure, so a caller can tell "this
// machine does not exist" from "the database is unreachable" -- which matters here because the
// two produce the *same* verdict on the wire (§4.1's uniform deny) and must not produce the
// same log line.
var ErrNotFound = errors.New("relay: not found")

// ErrScopeMismatch reports that two ids in one call name rows that do not belong together -- a key
// grant whose `machineId` is not the machine the caller may write for.
//
// Distinct from ErrNotFound because the two are different verdicts about different things: "there
// is no such row" is an answer about the database, and this is an answer about the caller. It is
// the same sentinel org.ErrScopeMismatch is in the other half of the port, for the same class of
// check (authorization matrix §B.3 "Twelfth").
var ErrScopeMismatch = errors.New("relay: those ids do not name the same machine")

// Machine is the subset of `public."Machine"` this relay reads.
//
// Five columns, not the row. `name` and `lastSeenAt` joined the original three when the registry
// arrived, because `MachineInfo` -- the payload of `registry.machine.online` -- carries both, and a
// relay that emitted a machine event without them would be emitting a different event from the one
// the TypeScript relay emits under the same name.
//
// The F1 lease columns are still absent, and now for a sharper reason than "no code needs them":
// they are superseded by `public."MachineFence"` (§10.1.2), which is the table the fence reads and
// writes. A struct carrying both would make it possible to decide against the dead copy.
type Machine struct {
	ID          string
	OwnerUserID string
	// WorkspaceID is empty when the machine belongs to no workspace, which is the common case
	// for a personal machine shared directly.
	WorkspaceID string
	// Name is free text chosen at enrolment. Carried into `MachineInfo`.
	Name string
	// LastSeenAt is the machine's liveness half. **Read, never written**: `touchMachine` is not
	// ported. See RegistryStore for what this relay does and does not write.
	LastSeenAt time.Time
}

// Session is the subset of `public."Session"` the lattice reads. `session.join` needs exactly
// one fact about a session: which machine it runs on.
type Session struct {
	ID        string
	MachineID string
}

// ShareRole is `public."Share".role`: the daemon's three-tier vocabulary.
type ShareRole string

const (
	ShareCollaborator ShareRole = "collaborator"
	ShareObserver     ShareRole = "observer"
)

// Store is everything the room lattice reads. Read-only by construction: there is no method
// here that could write, so an implementation that wanted to could not be reached through this
// interface.
//
// Every method returns ErrNotFound for a missing row rather than a zero value, because the
// lattice's layers are distinguished by *presence*: a share row with an unrecognised role must
// still shadow the workspace layer, exactly as it does in TypeScript, and a zero value could
// not say so.
type Store interface {
	// FindMachine reads one machine by id.
	FindMachine(ctx context.Context, machineID string) (Machine, error)
	// FindSession reads one session by id.
	FindSession(ctx context.Context, sessionID string) (Session, error)
	// FindShare reads an explicit machine share for one user.
	FindShare(ctx context.Context, machineID, userID string) (ShareRole, error)
	// FindWorkspaceMember reads a user's role in a workspace.
	FindWorkspaceMember(ctx context.Context, workspaceID, userID string) (Role, error)
	// FindProjectMember reads a user's role in a project.
	FindProjectMember(ctx context.Context, projectID, userID string) (Role, error)
	// FindProjectWorkspace reads which workspace a project belongs to.
	FindProjectWorkspace(ctx context.Context, projectID string) (string, error)
	// FindUserDisplayName reads the name a presence list shows for a user.
	FindUserDisplayName(ctx context.Context, userID string) (string, error)
	// ListWorkspacesForUser lists the workspaces a user belongs to, in any role.
	ListWorkspacesForUser(ctx context.Context, userID string) ([]string, error)
	// ListSharedMachinesForUser lists the machines explicitly shared with a user, independent of
	// any workspace.
	ListSharedMachinesForUser(ctx context.Context, userID string) ([]string, error)
}

// RegistryStore is the **write** side, and it is a second interface rather than five more methods
// on Store for the reason dbhandles.go sets out at length: the two are backed by different pools
// with different privileges, and a single interface would make "which handle does this run on" a
// property of the implementation rather than of the call.
//
// # Exactly which tables this may touch
//
// `public."Session"`, `public."MachineFence"` and `public."KeyGrant"`. That is the registry half of
// §10.1's split -- the half that stays with the relay -- and nothing else in this service writes
// anything.
//
// `KeyGrant` is the newest of the three and the one worth justifying, because it was previously
// refused here. It is relay-owned by every test §10.1 applies: `cadre-api` has no route that reads
// or writes it, the identity transfer does not name it, and its only writers are this relay's
// uplink handler and the TypeScript relay's `POST /machines/:id/key-grants`. What refusing it cost
// was concrete and silent -- a grantee left unable to decrypt an archive, with a log line on the
// server as the only trace.
//
// # What is deliberately absent
//
// `touchMachine`. The TypeScript relay stamps `Machine.lastSeenAt` on every uplink connect and
// disconnect, and that column lives on the *identity* table. Writing it would put this service's
// only write path into a row `cadre-api` owns the rest of, for a value nothing in this slice reads
// back. So `registry.machine.online` reports the `lastSeenAt` already on the row, and a machine's
// last-seen stamp is advanced by the TypeScript relay alone until §10.1.2's contract migration
// moves the liveness columns out of `Machine`. A client sees a stale `lastSeenAt` on a machine
// whose only uplink is to the Go relay; it does not see a wrong `online`, which is the field that
// answers the question anyone is asking.
type RegistryStore interface {
	// UpsertSession writes one session row, and reports whether it wrote.
	//
	// It refuses -- false, nil -- when a row with that id already exists on a **different**
	// machine. That is not a race guard, it is an authorization one: `sessionId` is chosen by the
	// daemon, so without it any enrolled machine could name another machine's session, pass the
	// caller's "this session is mine" check by declaring itself the owner, and reparent the row.
	// Everyone entitled to see the thief's machine could then attach to the victim's session. The
	// TypeScript store's upsert has no such condition; this is a deliberate divergence, and it is
	// in the direction of refusing something no legitimate daemon does -- nothing moves a session
	// between machines, and `session.fork` mints a new id on the target.
	UpsertSession(ctx context.Context, session RegistrySession) (bool, error)
	// RemoveSession deletes one session row **belonging to this machine**, and reports whether it
	// deleted one. Removing a row that is not there is not an error: a delete that raced another is
	// the same end state.
	//
	// Scoped by machine id in the statement rather than only by the caller's earlier check, because
	// the check and the delete are two round trips and the row can change owner in between.
	RemoveSession(ctx context.Context, sessionID, machineID string) (bool, error)
	// ListSessions reads a machine's sessions, oldest update first.
	ListSessions(ctx context.Context, machineID string) ([]RegistrySession, error)
	// ClaimMachineFence is F1's compare-and-set. It returns nil, nil when the machine id names no
	// machine -- "no such identity" is not an error, it is a claim with nothing to claim against,
	// and the TypeScript store answers it with `null` for the same reason.
	ClaimMachineFence(ctx context.Context, input FenceClaimInput) (*FenceClaimResult, error)
	// RecordMachineFenceConflict increments the operator-visible conflict counter without
	// touching the lease. Returns nil, nil for a machine id that names no machine.
	RecordMachineFenceConflict(ctx context.Context, machineID string, now time.Time) (*MachineFence, error)
	// ReadMachineFences reads the current lease of several machines at once, keyed by machine id,
	// with no entry for a machine that has no fence row.
	//
	// A **read** on the write side, and it belongs here rather than on Store for the reason
	// dbhandles.go gives: `public."MachineFence"` is a registry table, and putting a read of it on
	// the read-only lattice handle would spread one table's access across two pools with two
	// privilege sets. It is also the same handle that wrote the row, so a claim committed through
	// this process is visible to the sweep that checks it without waiting for replication.
	//
	// Batched because its only caller is FenceGuard.Sweep, which asks about every machine this node
	// holds an uplink for on a timer: one query per sweep rather than one per machine is the
	// difference between a fixed cost and a cost that scales with the fleet.
	ReadMachineFences(ctx context.Context, machineIDs []string) (map[string]MachineFence, error)
	// UpsertKeyGrant writes one boxed scope key for one grantee.
	//
	// Keyed on the **whole** composite primary key, `keyId` included. A rotation therefore adds a
	// row rather than replacing one, which is the property the grantee's access to older archive
	// chunks rests on: `listKeyGrants` hands back every epoch, and a store that overwrote would
	// leave them holding only the newest key and unable to open anything written before it.
	//
	// # `machineID` is the containment, and it is a parameter for that reason
	//
	// `machineID` is the machine the *caller* is entitled to write for -- the uplink's own id, or
	// the `:id` of `POST /machines/:id/key-grants`. The grant carries a `machineId` of its own,
	// chosen by whoever sent it, and the implementation refuses ErrScopeMismatch when the two
	// disagree.
	//
	// The authorization matrix §B.3 "Twelfth" names this as one of three store methods whose only
	// guard lives in a handler: `upsertKeyGrant` (`store-prisma.ts:1152`) validates nothing, and
	// `app.ts:1744` compares the two ids. That is a real capability rather than a theoretical one,
	// because the payload names its own subject: without the check, any enrolled machine can write
	// rows into another machine's `KeyGrant` and have the relay emit a `key.grant` naming that
	// machine, which the victim's own `GET /machines/:id/key-grants` then serves.
	//
	// Nothing here checks the *grantee*: a machine boxing its own scope key for whoever it likes is
	// the machine's prerogative, and it is what the TypeScript relay does.
	UpsertKeyGrant(ctx context.Context, machineID string, grant KeyGrant) error
}
