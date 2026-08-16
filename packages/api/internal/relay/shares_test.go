package relay

import (
	"context"
	"errors"
	"testing"
)

// computeMachineShares is the derived answer to "who may talk to this machine, at what role", and
// these cases are its precedence rules stated one at a time.
//
// The rules come from `packages/relay/src/effective-role.ts:61-86`. Each of them is a way a daemon's
// authorizer can be told the wrong thing, so each gets its own case rather than one table that
// would pass with three of five rules implemented.

func sharesFixture() *FixtureStore {
	return NewFixtureStore(Fixture{
		Machines: []FixtureMachine{
			{ID: testMachine, OwnerUserID: testOwner, WorkspaceID: testWorkspace},
			{ID: "m-personal", OwnerUserID: testOwner},
		},
		WorkspaceMembers: []FixtureMember{
			{WorkspaceID: testWorkspace, UserID: testOwner, Role: RoleOwner},
			{WorkspaceID: testWorkspace, UserID: testAdmin, Role: RoleAdmin},
			{WorkspaceID: testWorkspace, UserID: "u-viewer", Role: RoleViewer},
			{WorkspaceID: testWorkspace, UserID: "u-keyless", Role: RoleMember},
		},
		Users: []FixtureUser{
			{ID: testOwner, DisplayName: "Owner", PublicKey: "pk-owner"},
			{ID: testAdmin, DisplayName: "Admin", PublicKey: "pk-admin"},
			{ID: "u-viewer", DisplayName: "Viewer", PublicKey: "pk-viewer"},
			{ID: "u-keyless", DisplayName: "Keyless"},
			{ID: testStranger, DisplayName: "Stranger", PublicKey: "pk-stranger"},
		},
	})
}

func sharesByUser(t *testing.T, shares []MachineShareInfo) map[string]MachineShareInfo {
	t.Helper()
	byUser := make(map[string]MachineShareInfo, len(shares))
	for _, share := range shares {
		if _, duplicate := byUser[share.UserID]; duplicate {
			t.Fatalf("computeMachineShares returned user %q twice: %v", share.UserID, shares)
		}
		byUser[share.UserID] = share
	}
	return byUser
}

func TestAWorkspaceMembershipIsADerivedShare(t *testing.T) {
	store := sharesFixture()

	shares, err := computeMachineShares(context.Background(), store, testMachine)
	if err != nil {
		t.Fatalf("computeMachineShares: %v", err)
	}

	byUser := sharesByUser(t, shares)
	admin, ok := byUser[testAdmin]
	if !ok {
		t.Fatalf("a workspace admin is missing from the derived shares: %v", shares)
	}
	// `toDaemonShareRole`: everything that is not `viewer` becomes `collaborator`.
	if admin.Role != string(ShareCollaborator) {
		t.Fatalf("workspace admin derived as %q, want %q", admin.Role, ShareCollaborator)
	}
	if admin.PublicKey != "pk-admin" || admin.DisplayName != "Admin" || admin.MachineID != testMachine {
		t.Fatalf("the derived share does not carry the identity a daemon needs: %+v", admin)
	}
	if viewer := byUser["u-viewer"]; viewer.Role != string(ShareObserver) {
		t.Fatalf("workspace viewer derived as %q, want %q", viewer.Role, ShareObserver)
	}
}

func TestTheMachineOwnerIsNeverADerivedShare(t *testing.T) {
	store := sharesFixture()

	shares, err := computeMachineShares(context.Background(), store, testMachine)
	if err != nil {
		t.Fatalf("computeMachineShares: %v", err)
	}

	// The owner is a workspace member here, so an implementation that skipped the exclusion would
	// hand the daemon a `collaborator` entry for the person who already owns it -- which
	// `POST /machines/{id}/shares` refuses to create for the reason app.ts:1734 gives: a share row
	// on the owner *downgrades* them through the lattice.
	if _, listed := sharesByUser(t, shares)[testOwner]; listed {
		t.Fatalf("the machine owner appears in its own derived shares: %v", shares)
	}
}

func TestAUserWithNoPublicKeyIsNotADerivedShare(t *testing.T) {
	store := sharesFixture()

	shares, err := computeMachineShares(context.Background(), store, testMachine)
	if err != nil {
		t.Fatalf("computeMachineShares: %v", err)
	}

	// A daemon cannot box a session key for somebody with no key, so `MachineShareInfo.publicKey`
	// is `z.string().min(1)` and the derivation drops them rather than publishing an empty one.
	if _, listed := sharesByUser(t, shares)["u-keyless"]; listed {
		t.Fatalf("a user with no device key appears in the derived shares: %v", shares)
	}
}

func TestAnExplicitShareOverwritesTheWorkspaceDerivedRole(t *testing.T) {
	store := sharesFixture()
	if err := store.Registry().UpsertShare(context.Background(), testMachine, testAdmin, ShareObserver); err != nil {
		t.Fatalf("seeding the explicit share: %v", err)
	}

	shares, err := computeMachineShares(context.Background(), store, testMachine)
	if err != nil {
		t.Fatalf("computeMachineShares: %v", err)
	}

	// Last-write-wins, and the order is load-bearing: the explicit rows are applied *after* the
	// workspace-derived ones. An implementation that seeded the map from the shares first would
	// leave this admin a `collaborator` and silently un-demote every observer share in the fleet.
	admin := sharesByUser(t, shares)[testAdmin]
	if admin.Role != string(ShareObserver) {
		t.Fatalf("an explicit observer share resolved to %q, want %q", admin.Role, ShareObserver)
	}
}

func TestAnExplicitShareReachesAUserOutsideTheWorkspace(t *testing.T) {
	store := sharesFixture()
	if err := store.Registry().UpsertShare(context.Background(), "m-personal", testStranger, ShareCollaborator); err != nil {
		t.Fatalf("seeding the explicit share: %v", err)
	}

	shares, err := computeMachineShares(context.Background(), store, "m-personal")
	if err != nil {
		t.Fatalf("computeMachineShares: %v", err)
	}

	// A machine in no workspace derives nothing, so the explicit row is the whole answer -- which is
	// the personal-machine case Phase 3R exists for.
	byUser := sharesByUser(t, shares)
	if len(byUser) != 1 || byUser[testStranger].Role != string(ShareCollaborator) {
		t.Fatalf("a personal machine's explicit share did not stand alone: %v", shares)
	}
}

func TestAnUnknownMachineDerivesNoShares(t *testing.T) {
	store := sharesFixture()

	shares, err := computeMachineShares(context.Background(), store, "m-nope")
	if err != nil {
		t.Fatalf("computeMachineShares: %v", err)
	}
	if len(shares) != 0 {
		t.Fatalf("an unknown machine derived %d shares: %v", len(shares), shares)
	}
}

// The reads the machine surface added to Store, on the all-failing stub archive_lease_test.go
// declares. They live here rather than beside the type so that widening the interface does not touch
// the archive files, and they keep that stub's contract: **every** method fails, so a test asserting
// "a store failure is not a verdict" cannot accidentally get an answer from one that was forgotten.
func (brokenStore) FindUser(context.Context, string) (User, error) {
	return User{}, errors.New("postgres is unreachable")
}
func (brokenStore) ListShares(context.Context, string) ([]Share, error) {
	return nil, errors.New("postgres is unreachable")
}
func (brokenStore) ListWorkspaceMembers(context.Context, string) ([]WorkspaceMember, error) {
	return nil, errors.New("postgres is unreachable")
}
func (brokenStore) ListMachinesForUser(context.Context, string) ([]Machine, error) {
	return nil, errors.New("postgres is unreachable")
}

// failingShares is a Store whose workspace-member read fails.
type failingShares struct {
	Store
	err error
}

func (f failingShares) ListWorkspaceMembers(context.Context, string) ([]WorkspaceMember, error) {
	return nil, f.err
}

func TestADerivationFailureIsNotAnEmptyShareSet(t *testing.T) {
	boom := errors.New("postgres is unreachable")
	store := failingShares{Store: sharesFixture(), err: boom}

	shares, err := computeMachineShares(context.Background(), store, testMachine)
	if !errors.Is(err, boom) {
		t.Fatalf("computeMachineShares hid a store failure: shares=%v err=%v", shares, err)
	}
	// The consequence of getting this wrong is the whole reason it is asserted: an empty set is what
	// the backstop diffs against, so a swallowed read error would revoke every share on the machine.
	if len(shares) != 0 {
		t.Fatalf("a failed derivation returned %d shares", len(shares))
	}
}
