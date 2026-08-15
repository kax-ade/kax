package relay

import (
	"context"
	"errors"
)

// ErrNotFound is "no such row". Distinct from a query failure, so a caller can tell "this
// machine does not exist" from "the database is unreachable" -- which matters here because the
// two produce the *same* verdict on the wire (§4.1's uniform deny) and must not produce the
// same log line.
var ErrNotFound = errors.New("relay: not found")

// Machine is the subset of `public."Machine"` the lattice reads.
//
// Four columns, not the row: the F1 lease columns and `lastSeenAt` belong to code this slice
// does not have, and a struct carrying them would invite a write.
type Machine struct {
	ID          string
	OwnerUserID string
	// WorkspaceID is empty when the machine belongs to no workspace, which is the common case
	// for a personal machine shared directly.
	WorkspaceID string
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
}
