package relay

import (
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/db"
	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
	"github.com/AlayaGear/gear-cadre/services/api/internal/org"
)

/*
The two owner decisions of 2026-10-26 (issue #139), pinned over a real database and real routes.

 1. **Deny wins.** An explicit per-machine `denied` share, or a role-grid `none`, overrides the
    workspace role -- *every* workspace role, the workspace's own owner included. The workspace
    role is the default for an attached machine, not a floor under it. This retires #176's "the
    workspace role is a floor".
 2. **Only the machine's owner edits its permissions** (#175). A workspace manager administers the
    workspace -- membership, invites, auth keys, the machine's name -- but the grid, the per-person
    grants and the sharing switch are the host owner's alone.

Both already held when they were decided: rolelattice.Resolve short-circuits on `denied` before it
reads membership and its machine layer is terminal, and the three permission writes stand behind
`ownerOnly`. These cases exist so that stays true. lattice_test.go and machines_test.go cover the
same ground against an in-memory fixture and one workspace role at a time; this file walks every
workspace role through both services' resolvers and the HTTP gate against Postgres, which is where
a `WHERE` clause or a scan could reintroduce a floor without the fixture noticing.
*/

// decisionsWorld:
//
//	workspace w1: u_wsowner owner, u_admin admin, u_member member, u_viewer viewer,
//	              u_mowner member (owns m1)
//	machine  m1 in w1, owned by u_mowner, shared, default grid
//	u_stranger is in nothing
func decisionsWorld(t *testing.T, name string) (string, *PostgresStore, *PostgresRegistryStore, *org.Repository) {
	t.Helper()
	dsn := dbtest.FreshDatabase(t, name)
	dbtest.CreateRelayTables(t, dsn)
	for _, id := range []string{"u_wsowner", "u_admin", "u_member", "u_viewer", "u_mowner", "u_stranger"} {
		dbtest.SeedUser(t, dsn, id, id, id+"@example.test")
		// A live device each: the daemon roster drops anybody without one, so without these a
		// "denied user is absent from the roster" assertion would pass for the wrong reason.
		dbtest.SeedDevice(t, dsn, "d-"+id, id, "pk-"+id, "desktop", id, false)
	}
	dbtest.SeedWorkspace(t, dsn, "w1", "Workspace One")
	dbtest.SeedWorkspaceMember(t, dsn, "w1", "u_wsowner", "owner")
	dbtest.SeedWorkspaceMember(t, dsn, "w1", "u_admin", "admin")
	dbtest.SeedWorkspaceMember(t, dsn, "w1", "u_member", "member")
	dbtest.SeedWorkspaceMember(t, dsn, "w1", "u_viewer", "viewer")
	dbtest.SeedWorkspaceMember(t, dsn, "w1", "u_mowner", "member")
	dbtest.SeedSharedMachine(t, dsn, "m1", "pk-m1", "Machine One", "u_mowner", "w1")

	ctx := relayTestContext(t)
	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: "api"})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	store, registry := NewPostgresStores(database)
	return dsn, store, registry, org.NewRepository(database.Reader)
}

// decisionsHarness serves the machine routes over the Postgres stores.
func decisionsHarness(t *testing.T, store *PostgresStore, registry *PostgresRegistryStore) *machineHarness {
	t.Helper()
	harness := &machineHarness{
		grants:   newMemoryArchives(),
		live:     &fakeLiveness{up: map[string]bool{}, adverts: map[string]MachineAdvertisement{}},
		announce: &recordingAnnouncer{},
	}
	routes, err := NewMachineRoutes(MachineConfig{
		Store: store, Sessions: registry, Grants: harness.grants,
		Fences: registry, Writes: registry, Verifier: tokenAsPrincipal{},
		Liveness: harness.live, Announce: harness.announce,
		Logger: slog.New(slog.DiscardHandler),
		Now:    func() time.Time { return time.Unix(1_700_000_000, 0).UTC() },
	})
	if err != nil {
		t.Fatalf("NewMachineRoutes: %v", err)
	}
	harness.deps = routes.deps
	mux := http.NewServeMux()
	routes.register(mux)
	harness.server = httptest.NewServer(mux)
	t.Cleanup(harness.server.Close)
	return harness
}

// inRoster reports whether the daemon roster of m1 names a user.
func inRoster(t *testing.T, store *PostgresStore, userID string) bool {
	t.Helper()
	shares, err := computeMachineShares(relayTestContext(t), store, "m1")
	if err != nil {
		t.Fatalf("computeMachineShares: %v", err)
	}
	for _, share := range shares {
		if share.UserID == userID {
			return true
		}
	}
	return false
}

var everyWorkspaceRole = []struct {
	userID string
	role   string
}{
	{"u_wsowner", "owner"},
	{"u_admin", "admin"},
	{"u_member", "member"},
	{"u_viewer", "viewer"},
}

// TestDenyWinsOverEveryWorkspaceRole is decision 1, by the explicit share.
//
// The workspace owner is the row that matters most: under #176's floor rule they were the one
// person a machine owner could never hold off, and they are now refused like anybody else.
func TestDenyWinsOverEveryWorkspaceRole(t *testing.T) {
	for _, member := range everyWorkspaceRole {
		t.Run(member.role, func(t *testing.T) {
			dsn, store, registry, repository := decisionsWorld(t, "decisions_deny_"+member.role)
			harness := decisionsHarness(t, store, registry)
			ctx := relayTestContext(t)

			// Before the denial they reach the machine: otherwise the refusal below proves nothing.
			if got := harness.call(t, http.MethodGet, "/machines/m1/sessions", member.userID, nil); got.Status != http.StatusOK {
				t.Fatalf("a workspace %s was refused before any denial (%d); the case has no baseline",
					member.role, got.Status)
			}

			if !inRoster(t, store, member.userID) {
				t.Fatalf("a workspace %s is not in the daemon roster before any denial; the case has no baseline",
					member.role)
			}

			dbtest.SeedShare(t, dsn, "m1", member.userID, "denied")

			relayRole, err := EffectiveRole(ctx, store, member.userID, RoleScope{MachineID: "m1"})
			if err != nil {
				t.Fatalf("relay EffectiveRole: %v", err)
			}
			if relayRole != RoleNone {
				t.Fatalf("the relay resolves a denied workspace %s to %q on the machine, want none -- "+
					"the workspace role is acting as a floor", member.role, relayRole)
			}
			orgRole, err := org.EffectiveRole(ctx, repository, member.userID, org.RoleScope{MachineID: "m1"})
			if err != nil {
				t.Fatalf("org EffectiveRole: %v", err)
			}
			if orgRole != org.RoleNone {
				t.Fatalf("cadre-api resolves a denied workspace %s to %q on the machine, want none",
					member.role, orgRole)
			}

			denied := harness.call(t, http.MethodGet, "/machines/m1/sessions", member.userID, nil)
			stranger := harness.call(t, http.MethodGet, "/machines/m1/sessions", "u_stranger", nil)
			if denied.Status != http.StatusUnauthorized || denied != stranger {
				t.Fatalf("a denied workspace %s is not refused like a stranger:\n  denied:   %+v\n  stranger: %+v",
					member.role, denied, stranger)
			}

			if inRoster(t, store, member.userID) {
				t.Fatalf("the daemon is still told a denied workspace %s may connect", member.role)
			}

			// Per machine: the denial must not follow them to the workspace.
			workspaceRole, err := EffectiveRole(ctx, store, member.userID, RoleScope{WorkspaceID: "w1"})
			if err != nil {
				t.Fatalf("relay EffectiveRole (workspace): %v", err)
			}
			if string(workspaceRole) != member.role {
				t.Fatalf("a machine denial changed the workspace role to %q, want %q", workspaceRole, member.role)
			}
		})
	}
}

// TestAGridNoneWinsOverEveryWorkspaceRole is decision 1, by the role grid: the owner sets `none`
// for a workspace role and every holder of it loses the machine.
func TestAGridNoneWinsOverEveryWorkspaceRole(t *testing.T) {
	for _, member := range everyWorkspaceRole {
		t.Run(member.role, func(t *testing.T) {
			dsn, store, registry, repository := decisionsWorld(t, "decisions_grid_"+member.role)
			harness := decisionsHarness(t, store, registry)
			ctx := relayTestContext(t)

			dbtest.SeedMachineRolePolicy(t, dsn, "m1", member.role, "none")

			relayRole, err := EffectiveRole(ctx, store, member.userID, RoleScope{MachineID: "m1"})
			if err != nil {
				t.Fatalf("relay EffectiveRole: %v", err)
			}
			orgRole, err := org.EffectiveRole(ctx, repository, member.userID, org.RoleScope{MachineID: "m1"})
			if err != nil {
				t.Fatalf("org EffectiveRole: %v", err)
			}
			if relayRole != RoleNone || orgRole != org.RoleNone {
				t.Fatalf("a grid `none` for %s resolves to relay %q / cadre-api %q, want none on both",
					member.role, relayRole, orgRole)
			}
			if got := harness.call(t, http.MethodGet, "/machines/m1/sessions", member.userID, nil); got.Status != http.StatusUnauthorized {
				t.Fatalf("a workspace %s the grid gives `none` was admitted with %d", member.role, got.Status)
			}
			if inRoster(t, store, member.userID) {
				t.Fatalf("the daemon is still told a workspace %s the grid gives `none` may connect", member.role)
			}
		})
	}
}

// TestOnlyTheMachineOwnerEditsItsGrants is decision 2 (#175).
//
// The workspace owner and an admin both pass `CanManage` on the workspace, and both are refused --
// identically to a stranger -- by all three permission writes, with nothing written. They keep the
// management the decision leaves them: renaming the machine, which is `CanManage` over the machine.
// The machine's owner, a plain workspace member, may make every one of the writes.
func TestOnlyTheMachineOwnerEditsItsGrants(t *testing.T) {
	_, store, registry, _ := decisionsWorld(t, "decisions_owner_edits")
	harness := decisionsHarness(t, store, registry)
	ctx := relayTestContext(t)

	grid := map[string]any{"owner": "write", "admin": "none", "member": "write", "viewer": "none"}
	writes := []struct {
		name string
		path string
		body any
	}{
		{"the role grid", "/machines/m1/permissions/roles", grid},
		{"a person's grant", "/machines/m1/permissions/users/u_stranger", map[string]any{"permission": "write"}},
		{"a person's denial", "/machines/m1/permissions/users/u_member", map[string]any{"permission": "none"}},
		{"the sharing switch", "/machines/m1/sharing", map[string]any{"shared": false}},
	}

	for _, manager := range []string{"u_wsowner", "u_admin"} {
		for _, write := range writes {
			got := harness.call(t, http.MethodPut, write.path, manager, write.body)
			stranger := harness.call(t, http.MethodPut, write.path, "u_stranger", write.body)
			if got.Status != http.StatusUnauthorized || got != stranger {
				t.Fatalf("%s may write %s (%d), want the stranger's concealed 401:\n  manager:  %+v\n  stranger: %+v",
					manager, write.name, got.Status, got, stranger)
			}
		}
	}
	// Nothing landed.
	if stored, err := store.MachineRoleGrid(ctx, "m1"); err != nil || len(stored) != 0 {
		t.Fatalf("a refused grid write left %v (err %v)", stored, err)
	}
	for _, userID := range []string{"u_stranger", "u_member"} {
		if share, err := store.FindShare(ctx, "m1", userID); err == nil {
			t.Fatalf("a refused grant write stored %q for %s", share, userID)
		}
	}
	if machine, err := store.FindMachine(ctx, "m1"); err != nil || !machine.Shared {
		t.Fatalf("a refused sharing write switched the machine off (shared=%v, err %v)", machine.Shared, err)
	}

	// A manager keeps machine-scope management that is not a grant: the rename gate admits them.
	if got := harness.call(t, http.MethodPatch, "/machines/m1", "u_admin", map[string]any{"name": "renamed"}); got.Status != http.StatusOK {
		t.Fatalf("a workspace admin could not rename the machine (%d %s); decision 2 takes grants "+
			"away from managers, not management", got.Status, got.Body)
	}

	// The owner may do every write, and each one lands.
	for _, write := range writes {
		if got := harness.call(t, http.MethodPut, write.path, "u_mowner", write.body); got.Status != http.StatusOK {
			t.Fatalf("the machine's owner could not write %s: %d %s", write.name, got.Status, got.Body)
		}
	}
	if stored, err := store.MachineRoleGrid(ctx, "m1"); err != nil || stored["admin"] != "none" {
		t.Fatalf("the owner's grid write did not land: %v (err %v)", stored, err)
	}
	if share, err := store.FindShare(ctx, "m1", "u_stranger"); err != nil || share != ShareCollaborator {
		t.Fatalf("the owner's grant did not land: %q (err %v)", share, err)
	}
	if share, err := store.FindShare(ctx, "m1", "u_member"); err != nil || share != ShareDenied {
		t.Fatalf("the owner's denial did not land: %q (err %v)", share, err)
	}
	if machine, err := store.FindMachine(ctx, "m1"); err != nil || machine.Shared {
		t.Fatalf("the owner's sharing write did not land (shared=%v, err %v)", machine.Shared, err)
	}
}
