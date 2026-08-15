package relay

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"time"
)

// FixtureStore is a Store held in memory, loaded from a JSON document.
//
// # Why a relay binary can be started against one
//
// The acceptance oracle for this slice is TypeScript clients driving the *running Go server*
// (`packages/relay/src/go-relay-conformance.test.ts`). Those clients need a relay whose
// authorization data they control, and the two ways to give them one are a Postgres they seed
// or a document they write. The document wins here for one reason that is about the oracle
// rather than about convenience: what the conformance suite is testing is the wire and the
// lattice, and routing that test through `prisma db push` into a throwaway database would put
// a Node toolchain, a 19-migration history and a `DATABASE_URL` in the loop -- the last of
// which, on this machine, points at a live database. The SQL half is not left untested; it has
// its own test against real Postgres and Prisma-shaped DDL (pgstore_test.go).
//
// It is a fixture and it is named one. Nothing in production should start a relay this way,
// which is why cmd/cadre-relay refuses to unless the fixture path is given explicitly and logs
// what it did.
type FixtureStore struct {
	fixture Fixture
	// registry is the in-memory write side. It is a *pointer* field so that the FixtureStore value
	// and the FixtureRegistryStore built from it share one map, which is what makes a session
	// seeded in the fixture document visible to `session.join` after an uplink has removed it.
	registry *FixtureRegistryStore
}

// Fixture is the on-disk shape. Field names are the schema's column names so a reader can put
// the document beside `prisma/schema.prisma` and check it.
type Fixture struct {
	Machines []FixtureMachine `json:"machines"`
	Sessions []FixtureSession `json:"sessions"`
	Shares   []FixtureShare   `json:"shares"`
	// WorkspaceMembers and ProjectMembers carry the role verbatim, including a role outside the
	// vocabulary -- which is legal in the schema (the column is free text) and is the input
	// that proves the lattice keys on row *presence* rather than on the role's value.
	WorkspaceMembers []FixtureMember  `json:"workspaceMembers"`
	Projects         []FixtureProject `json:"projects"`
	ProjectMembers   []FixtureMember  `json:"projectMembers"`
	Users            []FixtureUser    `json:"users"`
}

type FixtureMachine struct {
	ID          string `json:"id"`
	OwnerUserID string `json:"ownerUserId"`
	WorkspaceID string `json:"workspaceId,omitempty"`
	// Name and LastSeenAt are what `MachineInfo` carries. Both optional: a fixture written before
	// the registry existed has neither, and a machine with an empty name and the zero instant is a
	// legible answer where inventing one would not be.
	Name string `json:"name,omitempty"`
	// LastSeenAt is RFC 3339. Anything else is left at the zero instant rather than refusing the
	// document, because this field feeds a display string and nothing decides anything from it.
	LastSeenAt string `json:"lastSeenAt,omitempty"`
}

// FixtureUser exists for one field: the display name a presence list shows. A user absent from the
// document is reported by id, which is what `live-core.ts` falls back to.
type FixtureUser struct {
	ID          string `json:"id"`
	DisplayName string `json:"displayName"`
}

type FixtureSession struct {
	ID        string `json:"id"`
	MachineID string `json:"machineId"`
	// The registry columns, all optional so a lattice-only fixture stays valid. A seeded session
	// with no `updatedAt` is stamped with the zero instant, which sorts first -- deterministic, and
	// visibly not a real timestamp.
	State         string `json:"state,omitempty"`
	Status        string `json:"status,omitempty"`
	EncryptedMeta string `json:"encryptedMeta,omitempty"`
	UpdatedAt     string `json:"updatedAt,omitempty"`
}

type FixtureShare struct {
	MachineID string    `json:"machineId"`
	UserID    string    `json:"userId"`
	Role      ShareRole `json:"role"`
}

type FixtureMember struct {
	// WorkspaceID is set on a workspace member, ProjectID on a project member.
	WorkspaceID string `json:"workspaceId,omitempty"`
	ProjectID   string `json:"projectId,omitempty"`
	UserID      string `json:"userId"`
	Role        Role   `json:"role"`
}

type FixtureProject struct {
	ID          string `json:"id"`
	WorkspaceID string `json:"workspaceId"`
}

// NewFixtureStore wraps a fixture, seeding the in-memory registry from its sessions.
func NewFixtureStore(fixture Fixture) *FixtureStore {
	return &FixtureStore{fixture: fixture, registry: newFixtureRegistryStore(fixture)}
}

// Registry is the write side that shares this store's session map.
//
// One map, not two, and that is what makes the fixture a usable oracle rather than a prop: a
// session an uplink has just upserted must be joinable by a client the very next message, and a
// session it removed must stop being. A FixtureStore with its own frozen copy of the document would
// answer both wrongly while every lattice test still passed.
func (s *FixtureStore) Registry() *FixtureRegistryStore { return s.registry }

// LoadFixtureStore reads a fixture document from disk.
func LoadFixtureStore(path string) (*FixtureStore, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("relay: cannot read the fixture at %q: %w", path, err)
	}
	var fixture Fixture
	// Unknown members are refused rather than ignored: a fixture with `workspace_members`
	// instead of `workspaceMembers` would otherwise start a relay that denies everything, and
	// the symptom -- every join refused -- is indistinguishable from the lattice working.
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&fixture); err != nil {
		return nil, fmt.Errorf("relay: the fixture at %q is not usable: %w", path, err)
	}
	return NewFixtureStore(fixture), nil
}

func (s *FixtureStore) FindMachine(_ context.Context, machineID string) (Machine, error) {
	for _, machine := range s.fixture.Machines {
		if machine.ID == machineID {
			lastSeenAt, _ := time.Parse(time.RFC3339, machine.LastSeenAt)
			return Machine{
				ID: machine.ID, OwnerUserID: machine.OwnerUserID, WorkspaceID: machine.WorkspaceID,
				Name: machine.Name, LastSeenAt: lastSeenAt,
			}, nil
		}
	}
	return Machine{}, fmt.Errorf("%w: machine %q", ErrNotFound, machineID)
}

// FindSession reads the live registry, not the document. See FixtureStore.Registry.
func (s *FixtureStore) FindSession(_ context.Context, sessionID string) (Session, error) {
	session, ok := s.registry.find(sessionID)
	if !ok {
		return Session{}, fmt.Errorf("%w: session %q", ErrNotFound, sessionID)
	}
	return Session{ID: session.SessionID, MachineID: session.MachineID}, nil
}

func (s *FixtureStore) FindUserDisplayName(_ context.Context, userID string) (string, error) {
	for _, user := range s.fixture.Users {
		if user.ID == userID {
			return user.DisplayName, nil
		}
	}
	return "", fmt.Errorf("%w: user %q", ErrNotFound, userID)
}

func (s *FixtureStore) ListWorkspacesForUser(_ context.Context, userID string) ([]string, error) {
	ids := []string{}
	for _, member := range s.fixture.WorkspaceMembers {
		if member.UserID == userID && member.WorkspaceID != "" {
			ids = append(ids, member.WorkspaceID)
		}
	}
	return ids, nil
}

func (s *FixtureStore) ListSharedMachinesForUser(_ context.Context, userID string) ([]string, error) {
	ids := []string{}
	for _, share := range s.fixture.Shares {
		if share.UserID == userID {
			ids = append(ids, share.MachineID)
		}
	}
	return ids, nil
}

func (s *FixtureStore) FindShare(_ context.Context, machineID, userID string) (ShareRole, error) {
	for _, share := range s.fixture.Shares {
		if share.MachineID == machineID && share.UserID == userID {
			return share.Role, nil
		}
	}
	return "", fmt.Errorf("%w: share %q/%q", ErrNotFound, machineID, userID)
}

func (s *FixtureStore) FindWorkspaceMember(_ context.Context, workspaceID, userID string) (Role, error) {
	for _, member := range s.fixture.WorkspaceMembers {
		if member.WorkspaceID == workspaceID && member.UserID == userID {
			return member.Role, nil
		}
	}
	return RoleNone, fmt.Errorf("%w: workspace member %q/%q", ErrNotFound, workspaceID, userID)
}

func (s *FixtureStore) FindProjectMember(_ context.Context, projectID, userID string) (Role, error) {
	for _, member := range s.fixture.ProjectMembers {
		if member.ProjectID == projectID && member.UserID == userID {
			return member.Role, nil
		}
	}
	return RoleNone, fmt.Errorf("%w: project member %q/%q", ErrNotFound, projectID, userID)
}

func (s *FixtureStore) FindProjectWorkspace(_ context.Context, projectID string) (string, error) {
	for _, project := range s.fixture.Projects {
		if project.ID == projectID {
			return project.WorkspaceID, nil
		}
	}
	return "", fmt.Errorf("%w: project %q", ErrNotFound, projectID)
}
