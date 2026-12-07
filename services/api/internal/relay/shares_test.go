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
			{ID: testMachine, OwnerUserID: testOwner, WorkspaceID: testWorkspace, Shared: true},
			{ID: "m-personal", OwnerUserID: testOwner, Shared: true},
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
			{ID: "u-viewer", DisplayName: "Viewer", PublicKey: "pk-viewer", RecoveryPublicKey: "upk-viewer"},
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

// The union, in the direction that used to be a downgrade.
//
// An `observer` grant on a workspace admin no longer demotes them: the grid and the grant *add*, and
// a maximum can only raise. This is the behaviour change the permissions pane rests on, and it is
// asserted rather than left to be discovered -- demoting one person is what `denied` is for, which
// the next test covers.
func TestAnExplicitShareUnionsWithTheWorkspaceDerivedRole(t *testing.T) {
	store := sharesFixture()
	if err := store.Registry().UpsertShare(context.Background(), testMachine, testAdmin, ShareObserver); err != nil {
		t.Fatalf("seeding the explicit share: %v", err)
	}

	shares, err := computeMachineShares(context.Background(), store, testMachine)
	if err != nil {
		t.Fatalf("computeMachineShares: %v", err)
	}

	admin := sharesByUser(t, shares)[testAdmin]
	if admin.Role != string(ShareCollaborator) {
		t.Fatalf("an observer grant on an admin resolved to %q, want %q: the two layers union",
			admin.Role, ShareCollaborator)
	}
}

// A `denied` row takes the user out of the set, and it must do so by an explicit branch.
//
// Two ways to get this wrong, both of which this catches. Treating `denied` as a zero and taking a
// maximum against the grid leaves the admin a `collaborator`. Letting it travel verbatim puts
// `"denied"` in `MachineShareInfo.role`, which `ShareRole` cannot parse -- the Rust client happens
// to drop such an element, so it would be right by accident on one path and wrong on the socket one.
func TestADeniedShareRemovesTheUserFromTheDerivedSet(t *testing.T) {
	store := sharesFixture()
	if err := store.Registry().UpsertShare(context.Background(), testMachine, testAdmin, ShareDenied); err != nil {
		t.Fatalf("seeding the denial: %v", err)
	}

	shares, err := computeMachineShares(context.Background(), store, testMachine)
	if err != nil {
		t.Fatalf("computeMachineShares: %v", err)
	}

	for _, share := range shares {
		if share.Role == string(ShareDenied) {
			t.Fatalf("a denial travelled verbatim as a role: %+v", share)
		}
	}
	if admin, listed := sharesByUser(t, shares)[testAdmin]; listed {
		t.Fatalf("a denied admin is still in the derived shares as %q", admin.Role)
	}
}

// The grid replaces the hardcoded mapping, and the default is the point of the change.
//
// `u-keyless` is the fixture's only plain `member`, and it has no device key, so this asserts
// against the grid directly rather than through the derived set -- which drops keyless users for a
// different reason and would make the test pass without the grid being consulted at all.
func TestTheDefaultGridMakesAWorkspaceMemberARead(t *testing.T) {
	store := sharesFixture()
	grid, err := store.MachineRoleGrid(context.Background(), testMachine)
	if err != nil {
		t.Fatalf("MachineRoleGrid: %v", err)
	}
	if len(grid) != 0 {
		t.Fatalf("a machine whose owner never set a grid has %d stored rows, want none", len(grid))
	}
	if got := GridPermissionFor(grid, RoleMember); got != PermissionRead {
		t.Fatalf("the default grid gives a member %q, want %q: a plain workspace member used to "+
			"hold write access on every machine in the workspace", got, PermissionRead)
	}
	if got := GridPermissionFor(grid, RoleAdmin); got != PermissionWrite {
		t.Fatalf("the default grid gives an admin %q, want %q", got, PermissionWrite)
	}
}

// The two resolvers must agree about a stored role neither vocabulary contains.
//
// Raised by an independent review, and it was a real disagreement: `PermissionOfShare` defaulted an
// unknown value to `none` while `rolelattice.ShareToRole` has always read one as `viewer`, so a
// corrupt row let a user into the room and then dropped them from the daemon's roster. Both now
// read it as read-access -- the direction `ShareToRole` documents, so that a role somebody renames
// does not silently revoke.
func TestAnUnrecognisedStoredRoleReadsTheSameWayInBothResolvers(t *testing.T) {
	store := sharesFixture()
	ctx := context.Background()
	if err := store.Registry().UpsertShare(ctx, "m-personal", testStranger, ShareRole("wat")); err != nil {
		t.Fatalf("seeding the corrupt row: %v", err)
	}

	shares, err := computeMachineShares(ctx, store, "m-personal")
	if err != nil {
		t.Fatalf("computeMachineShares: %v", err)
	}
	stranger, listed := sharesByUser(t, shares)[testStranger]
	if !listed {
		t.Fatalf("an unrecognised role dropped the user from the roster: %+v", shares)
	}
	if stranger.Role != string(ShareObserver) {
		t.Fatalf("an unrecognised role derived as %q, want %q", stranger.Role, ShareObserver)
	}

	role, err := EffectiveRole(ctx, store, testStranger, RoleScope{MachineID: "m-personal"})
	if err != nil {
		t.Fatalf("EffectiveRole: %v", err)
	}
	if role != RoleViewer {
		t.Fatalf("the lattice read the same row as %q while the roster said %q", role, stranger.Role)
	}
}

// A grid entry that exists and holds nonsense is `none`, where an *absent* one is the default.
//
// Also raised by review. Sharing one arm between the two makes a mangled `admin` row grant `write`
// -- a fail-open on precisely the value an owner set out to restrict. The CHECK constraint makes it
// unreachable through this database, which is not a reason for the resolver to fail open if a
// replica restored from elsewhere ever presents one.
func TestACorruptGridEntryGrantsNothingWhileAnAbsentOneTakesTheDefault(t *testing.T) {
	if got := GridPermissionFor(map[string]string{}, RoleAdmin); got != PermissionWrite {
		t.Errorf("an absent entry read as %q, want the default %q", got, PermissionWrite)
	}
	if got := GridPermissionFor(map[string]string{"admin": "collaborator"}, RoleAdmin); got != PermissionNone {
		t.Errorf("a corrupt entry read as %q, want %q", got, PermissionNone)
	}
	if got := GridPermissionFor(map[string]string{"admin": ""}, RoleAdmin); got != PermissionNone {
		t.Errorf("an empty entry read as %q, want %q", got, PermissionNone)
	}
}

// A grid of `none` for a role removes every member holding it, and a grant is how one comes back.
func TestAGridOfNoneSuppressesAWorkspaceRole(t *testing.T) {
	store := sharesFixture()
	ctx := context.Background()
	if err := store.Registry().ReplaceMachineRoleGrid(ctx, testMachine, map[Role]Permission{
		RoleOwner: PermissionWrite, RoleAdmin: PermissionNone,
		RoleMember: PermissionNone, RoleViewer: PermissionNone,
	}); err != nil {
		t.Fatalf("seeding the grid: %v", err)
	}

	shares, err := computeMachineShares(ctx, store, testMachine)
	if err != nil {
		t.Fatalf("computeMachineShares: %v", err)
	}
	if len(shares) != 0 {
		t.Fatalf("a grid of none derived %d shares, want none: %+v", len(shares), shares)
	}

	if err := store.Registry().UpsertShare(ctx, testMachine, testAdmin, ShareCollaborator); err != nil {
		t.Fatalf("seeding the grant: %v", err)
	}
	shares, err = computeMachineShares(ctx, store, testMachine)
	if err != nil {
		t.Fatalf("computeMachineShares: %v", err)
	}
	admin, listed := sharesByUser(t, shares)[testAdmin]
	if !listed || admin.Role != string(ShareCollaborator) {
		t.Fatalf("a grant did not raise a user the grid had set to none: %+v", shares)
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
func (brokenStore) ReadShareManifest(context.Context, string) (*SignedShareManifest, error) {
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

// A derived share carries the sharee's account root, so the daemon can pin it on first sight and
// refuse any device the relay lists that the root did not certify (issue #924). Without it the
// sharee's device list is the relay's word alone. An account with no root sends none, rather than an
// empty pin that every certificate would fail against.
func TestADerivedShareCarriesTheShareesRoot(t *testing.T) {
	shares, err := computeMachineShares(context.Background(), sharesFixture(), testMachine)
	if err != nil {
		t.Fatalf("computeMachineShares: %v", err)
	}
	byUser := sharesByUser(t, shares)
	if got := byUser["u-viewer"].UPK; got != "upk-viewer" {
		t.Fatalf("the viewer's share carries root %q, want upk-viewer", got)
	}
	if got := byUser[testAdmin].UPK; got != "" {
		t.Fatalf("a rootless account's share carries root %q, want none", got)
	}
}

// TestPublicWorkspaceViewerNeverGetsCollaboratorShare pins #999 §1 decision 4 on the relay's
// share derivation and effective-role paths: a viewer in a public workspace never receives a
// `collaborator` share from a machine role grid, even when the machine owner configured
// `viewer: write` in the grid.
func TestPublicWorkspaceViewerNeverGetsCollaboratorShare(t *testing.T) {
	store := NewFixtureStore(Fixture{
		Machines: []FixtureMachine{
			{ID: testMachine, OwnerUserID: testOwner, WorkspaceID: testWorkspace, Shared: true, WorkspacePublic: true},
		},
		WorkspaceMembers: []FixtureMember{
			{WorkspaceID: testWorkspace, UserID: testOwner, Role: RoleOwner},
			{WorkspaceID: testWorkspace, UserID: "u-public-joiner", Role: RoleViewer},
		},
		Users: []FixtureUser{
			{ID: testOwner, DisplayName: "Owner", PublicKey: "pk-owner"},
			{ID: "u-public-joiner", DisplayName: "Joiner", PublicKey: "pk-joiner"},
		},
	})
	if err := store.Registry().ReplaceMachineRoleGrid(context.Background(), testMachine, map[Role]Permission{
		RoleOwner:  PermissionWrite,
		RoleAdmin:  PermissionWrite,
		RoleMember: PermissionWrite,
		RoleViewer: PermissionWrite,
	}); err != nil {
		t.Fatalf("ReplaceMachineRoleGrid: %v", err)
	}

	shares, err := computeMachineShares(context.Background(), store, testMachine)
	if err != nil {
		t.Fatalf("computeMachineShares: %v", err)
	}
	joiner, ok := sharesByUser(t, shares)["u-public-joiner"]
	if !ok {
		t.Fatalf("public workspace viewer missing from derived shares: %v", shares)
	}
	if joiner.Role != string(ShareObserver) {
		t.Fatalf("public workspace viewer derived as %q, want %q (composition guard)", joiner.Role, ShareObserver)
	}

	resolved, err := EffectiveRole(context.Background(), store, "u-public-joiner", RoleScope{MachineID: testMachine})
	if err != nil {
		t.Fatalf("EffectiveRole: %v", err)
	}
	if CanWrite(resolved) {
		t.Fatalf("public workspace viewer resolved to %q (CanWrite=true), want read-only role", resolved)
	}
}
