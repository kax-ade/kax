package relay

import (
	"context"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/tokens"
)

// Deny wins on the event path (issue #139), through the real broadcast sites.
//
// registry_rooms_test.go asserts machineAudience against the lattice; this asserts that the server
// actually *uses* it. Every person below joins `ws:ws-1` by membership and `u-denied` also joins
// `share:m-1` by holding a row, so a relay that addressed those rooms would deliver to all three.
// The machine's own permissions admit only `u-member`: `u-denied` is a workspace admin the owner
// denied by name, and `u-gridless` holds a role the grid sets to `none`.
func TestRegistryEventsSkipPeopleTheMachineDenies(t *testing.T) {
	t.Parallel()
	fixture := Fixture{
		Machines: []FixtureMachine{{ID: testMachine, OwnerUserID: testOwner, WorkspaceID: "ws-1", Name: "dev-box", Shared: true}},
		Shares:   []FixtureShare{{MachineID: testMachine, UserID: "u-denied", Role: ShareDenied}},
		WorkspaceMembers: []FixtureMember{
			{WorkspaceID: "ws-1", UserID: "u-member", Role: RoleMember},
			{WorkspaceID: "ws-1", UserID: "u-denied", Role: RoleAdmin},
			{WorkspaceID: "ws-1", UserID: "u-gridless", Role: RoleViewer},
		},
		Users: []FixtureUser{{ID: testOwner, DisplayName: "Owner"}},
	}
	var store *FixtureStore
	h := newHarness(t, fixture, func(config *Config) { store = config.Store.(*FixtureStore) })
	if err := store.Registry().ReplaceMachineRoleGrid(context.Background(), testMachine, map[Role]Permission{
		RoleOwner: PermissionWrite, RoleAdmin: PermissionWrite, RoleMember: PermissionRead, RoleViewer: PermissionNone,
	}); err != nil {
		t.Fatalf("ReplaceMachineRoleGrid: %v", err)
	}

	join := func(userID string) *client {
		c := h.dial(t)
		c.hello(h.token(t, tokens.KindUser, userID), "h")
		// Their own registry.user.online, and then the workspace's presence chatter as the others
		// connect: drained so the assertions below are about machine events alone.
		c.expectEvent(2*time.Second, "registry")
		return c
	}
	owner := join(testOwner)
	member := join("u-member")
	denied := join("u-denied")
	gridless := join("u-gridless")
	for _, c := range []*client{owner, member, denied, gridless} {
		drainEvents(c)
	}

	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h")
	expectRegistry(t, owner, "registry.machine.online")
	expectRegistry(t, member, "registry.machine.online")

	machine.sendJSON("uplink", "", map[string]any{
		"type": "uplink.session.upsert", "session": registrySession("s-deny", testMachine, "2026-08-15T11:00:00.000Z"),
	})
	expectRegistry(t, owner, "registry.session.upsert")
	expectRegistry(t, member, "registry.session.upsert")

	denied.expectNoEvent(300 * time.Millisecond)
	gridless.expectNoEvent(300 * time.Millisecond)
}
