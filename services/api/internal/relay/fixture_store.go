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
	// WorkspacePrivate marks the machine's workspace as not trusted, which no real database can
	// hold yet (#981) -- it exists so the relay's refusal to hold keys there can be tested.
	WorkspacePrivate bool `json:"workspacePrivate,omitempty"`
	// WorkspacePublic marks the machine's workspace as visibility=public (#999 §1) so the
	// public-workspace composition guard can be tested without Postgres.
	WorkspacePublic bool `json:"workspacePublic,omitempty"`
	// PublicKey is the machine's enrolled ed25519 key, for the relay-held key tests (issue #980).
	PublicKey string `json:"publicKey,omitempty"`
	// Name and LastSeenAt are what `MachineInfo` carries. Both optional: a fixture written before
	// the registry existed has neither, and a machine with an empty name and the zero instant is a
	// legible answer where inventing one would not be.
	Name string `json:"name,omitempty"`
	// LastSeenAt is RFC 3339. Anything else is left at the zero instant rather than refusing the
	// document, because this field feeds a display string and nothing decides anything from it.
	LastSeenAt string `json:"lastSeenAt,omitempty"`
	// Shared is the sharing switch, and it is **omitempty with a false zero** deliberately: a
	// fixture that does not mention it declares a machine nobody but its owner can reach, which is
	// the state the column defaults to and the state every existing machine is in after
	// `00011_machine_sharing.sql`. A fixture exercising the workspace or share legs of the lattice
	// has to say `"shared": true`, the same way the product requires an owner to say it.
	Shared bool `json:"shared,omitempty"`
}

// FixtureUser is a user as the machine routes and a derived share see them.
//
// `DisplayName` is what a presence list shows; a user absent from the document is reported by id,
// which is what `live-core.ts` falls back to. The fixture has no `Device` table, so the document
// carries the *answer* to the device join rather than the join.
//
// Two spellings of that answer, and both are kept:
//
//   - `publicKey` is the one-device shorthand, and it is what every fixture written before issue
//     #180 uses. It stands for a single live device whose id is `""` -- the same id a grant from a
//     daemon that predates per-device grants carries, so a fixture relay reproduces the legacy row
//     exactly.
//   - `devices` is the full set, oldest first, and is what a multi-device case needs. When it is
//     present `publicKey` is ignored, because two sources for one fact is how they drift.
type FixtureUser struct {
	ID          string      `json:"id"`
	DisplayName string      `json:"displayName"`
	PublicKey   string      `json:"publicKey,omitempty"`
	Devices     []DeviceKey `json:"devices,omitempty"`
	// RecoveryPublicKey is the account root, `User."recoveryPublicKey"`. Empty for an account that
	// never provisioned recovery, which is what every fixture written before issue #924 describes.
	RecoveryPublicKey string `json:"recoveryPublicKey,omitempty"`
}

// deviceKeys is the fixture's device set, with the one-device shorthand expanded.
//
// A **copy**, never the document's own slice. Store's contract is that a caller owns what it is
// handed (see User.Devices), and the share sweep is why that matters: it keeps the previous
// derivation as its snapshot and diffs the next one against it, so if both shared one backing array
// an in-place edit would move the held value and the new one together, reflect.DeepEqual would
// report no change, and the re-seal a device enrolment is supposed to trigger would never be
// announced. The Postgres store gets this for free -- json.Unmarshal allocates per call -- and this
// one had to be told. Raised by an independent review.
func (u FixtureUser) deviceKeys() []DeviceKey {
	if len(u.Devices) > 0 {
		return append([]DeviceKey(nil), u.Devices...)
	}
	if u.PublicKey == "" {
		return nil
	}
	return []DeviceKey{{PublicKey: u.PublicKey}}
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

// FindMachine answers from the document, except for `shared`, which prefers whatever
// `PUT /machines/{id}/sharing` last wrote -- for the reason the share and grid reads go through the
// registry: a switch flipped by a route must be visible to the very next read, and a store answering
// from a frozen copy of the fixture would keep reporting the old visibility while every route test
// passed.
func (s *FixtureStore) FindMachine(_ context.Context, machineID string) (Machine, error) {
	for _, machine := range s.fixture.Machines {
		if machine.ID == machineID {
			lastSeenAt, _ := time.Parse(time.RFC3339, machine.LastSeenAt)
			shared := machine.Shared
			if written, ok := s.registry.machineShared(machine.ID); ok {
				shared = written
			}
			// The names come from the registry side too, and for the reason `shared` does: they are
			// writable, and this store's whole point is that a write is visible to the very next
			// read. See FixtureStore.Registry.
			names, known := s.registry.machineNamesFor(machine.ID)
			if !known {
				names = machineNames{name: machine.Name}
			}
			return Machine{
				ID: machine.ID, OwnerUserID: machine.OwnerUserID, WorkspaceID: machine.WorkspaceID,
				Name: names.name, NameOverride: names.override, LastSeenAt: lastSeenAt,
				Shared: shared,
				// Every workspace is trusted (`Workspace_trustMode_trusted_only`), so a fixture
				// machine in one is in a trusted one; a fixture can say otherwise to test the refusal.
				WorkspaceTrusted: machine.WorkspaceID != "" && !machine.WorkspacePrivate,
				WorkspacePublic:  machine.WorkspaceID != "" && machine.WorkspacePublic,
				PublicKey:        machine.PublicKey,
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

// FindUserIdentity answers from the document. The fixture has no avatar column, so everybody in it
// renders as their initials -- which is the state the conformance oracle should describe, because a
// fixture that invented picture tokens would be asserting bytes no `GET /users/{id}/avatar` could
// serve.
func (s *FixtureStore) FindUserIdentity(ctx context.Context, userID string) (UserIdentity, error) {
	name, err := s.FindUserDisplayName(ctx, userID)
	if err != nil {
		return UserIdentity{}, err
	}
	return UserIdentity{DisplayName: name}, nil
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

// FindUser answers from the document, reporting no key rather than refusing for a user it has no
// entry for -- the same fallback FindUserDisplayName makes, and the state a derived share drops.
func (s *FixtureStore) FindUser(_ context.Context, userID string) (User, error) {
	for _, user := range s.fixture.Users {
		if user.ID == userID {
			return User{
				ID: user.ID, DisplayName: user.DisplayName, Devices: user.deviceKeys(),
				RootPublicKey: user.RecoveryPublicKey,
			}, nil
		}
	}
	return User{}, fmt.Errorf("%w: user %q", ErrNotFound, userID)
}

// The three share reads go through the registry, not the document, for FindSession's reason: a share
// written by `POST /machines/{id}/shares` must be visible to the very next `GET`, and a store
// answering from a frozen copy of the fixture would report the old role while every route test
// passed. See FixtureStore.Registry.
func (s *FixtureStore) ListSharedMachinesForUser(_ context.Context, userID string) ([]string, error) {
	ids := []string{}
	ids = append(ids, s.registry.sharesForUser(userID)...)
	return ids, nil
}

func (s *FixtureStore) FindShare(_ context.Context, machineID, userID string) (ShareRole, error) {
	role, ok := s.registry.findShare(machineID, userID)
	if !ok {
		return "", fmt.Errorf("%w: share %q/%q", ErrNotFound, machineID, userID)
	}
	return role, nil
}

func (s *FixtureStore) ListShares(_ context.Context, machineID string) ([]Share, error) {
	return s.registry.listShares(machineID), nil
}

// MachineRoleGrid goes through the registry rather than the document, for the reason the three
// share reads do: a grid written by `PUT /machines/{id}/permissions/roles` must be visible to the
// very next `GET`, and a store answering from a frozen copy of the fixture would report the old
// permissions while every route test passed.
func (s *FixtureStore) MachineRoleGrid(_ context.Context, machineID string) (map[string]string, error) {
	return s.registry.machineRoleGrid(machineID), nil
}

func (s *FixtureStore) MentionsForUser(_ context.Context, userID string) ([]MentionRow, error) {
	return s.registry.mentionsForUser(userID), nil
}

func (s *FixtureStore) MentionsForMachine(_ context.Context, machineID string) (map[string]map[string]int, error) {
	return s.registry.mentionsForMachine(machineID), nil
}

func (s *FixtureStore) ReadShareManifest(_ context.Context, machineID string) (*SignedShareManifest, error) {
	return s.registry.readShareManifest(machineID), nil
}

func (s *FixtureStore) ListWorkspaceMembers(_ context.Context, workspaceID string) ([]WorkspaceMember, error) {
	members := []WorkspaceMember{}
	for _, member := range s.fixture.WorkspaceMembers {
		if member.WorkspaceID == workspaceID {
			members = append(members, WorkspaceMember{UserID: member.UserID, Role: member.Role})
		}
	}
	return members, nil
}

// ListMachinesForUser reproduces the disjunction the SQL expresses, in the order the document
// declares machines -- which stands in for `ORDER BY "createdAt"`, the fixture having no such
// column.
func (s *FixtureStore) ListMachinesForUser(ctx context.Context, userID string) ([]Machine, error) {
	machines := []Machine{}
	for _, declared := range s.fixture.Machines {
		machine, err := s.FindMachine(ctx, declared.ID)
		if err != nil {
			return nil, err
		}
		owned := machine.OwnerUserID == userID
		_, granted := s.registry.findShare(machine.ID, userID)
		member := false
		if machine.WorkspaceID != "" {
			if _, err := s.FindWorkspaceMember(ctx, machine.WorkspaceID, userID); err == nil {
				member = true
			}
		}
		// The sharing switch guards the two derived legs and not ownership, exactly as the SQL
		// spells it. See PostgresStore.ListMachinesForUser for why it is a term of the disjunction
		// rather than a filter over its result.
		if owned || (machine.Shared && (granted || member)) {
			machines = append(machines, machine)
		}
	}
	return machines, nil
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
