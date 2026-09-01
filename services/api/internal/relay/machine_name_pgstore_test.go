package relay

import (
	"testing"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/dbtest"
)

// The two name statements, against real Postgres.
//
// The fixture store reproduces their *semantics* and cannot prove their SQL: `IS DISTINCT FROM`,
// `NULLIF($2, ”)` and the `Machine_nameOverride_nonempty` CHECK are all things only a server
// evaluates. Getting the first wrong makes every reconnect look like a rename; getting the second
// wrong makes a reset violate the constraint and fail the request that should have succeeded.
//
// Like every Postgres case here, it skips without DATABASE_URL. See internal/dbtest.
func TestTheRegistryStoreWritesTheTwoMachineNameColumns(t *testing.T) {
	store, registry, dsn, ctx := newTestPostgresStores(t, "machine_names")
	dbtest.SeedUser(t, dsn, "u-owner", "Owner", "")
	dbtest.SeedMachine(t, dsn, "m-1", "pk-m-1", "dev-box", "u-owner", "")

	effective := func(what string) Machine {
		t.Helper()
		machine, err := store.FindMachine(ctx, "m-1")
		if err != nil {
			t.Fatalf("FindMachine after %s: %v", what, err)
		}
		return machine
	}

	// A freshly enrolled row follows its default and has no override.
	if machine := effective("the seed"); machine.NameOverride != "" || machine.EffectiveName() != "dev-box" {
		t.Fatalf("a freshly enrolled machine is %+v, want no override over dev-box", machine)
	}

	changed, err := registry.SetMachineDefaultName(ctx, "m-1", "build box")
	if err != nil || !changed {
		t.Fatalf("SetMachineDefaultName = %v, %v; want a change", changed, err)
	}
	if machine := effective("a new default"); machine.EffectiveName() != "build box" {
		t.Errorf("effective name = %q, want the new default", machine.EffectiveName())
	}
	// `IS DISTINCT FROM`: re-advertising the same default is not a change. This is what keeps a
	// reconnect from broadcasting a rename nobody made.
	if changed, err := registry.SetMachineDefaultName(ctx, "m-1", "build box"); err != nil || changed {
		t.Errorf("re-advertising the same default = %v, %v; want no change", changed, err)
	}

	// An override wins, and the default underneath it survives.
	if changed, err := registry.SetMachineNameOverride(ctx, "m-1", "the loud one"); err != nil || !changed {
		t.Fatalf("SetMachineNameOverride = %v, %v; want a change", changed, err)
	}
	if machine := effective("an override"); machine.EffectiveName() != "the loud one" || machine.Name != "build box" {
		t.Errorf("after an override: %+v, want the loud one over build box", machine)
	}

	// The default keeps moving underneath the override without disturbing it: the whole
	// inherit-versus-override rule, in the one place a future edit to the UPDATE could break it.
	if _, err := registry.SetMachineDefaultName(ctx, "m-1", "ci-01"); err != nil {
		t.Fatalf("SetMachineDefaultName under an override: %v", err)
	}
	if machine := effective("a default under an override"); machine.EffectiveName() != "the loud one" {
		t.Errorf("effective name = %q, want the override to have survived", machine.EffectiveName())
	}

	// `NULLIF($2, '')`: the empty string is the clear, and it must reach the column as NULL rather
	// than violating the non-empty CHECK.
	if changed, err := registry.SetMachineNameOverride(ctx, "m-1", ""); err != nil || !changed {
		t.Fatalf("clearing the override = %v, %v; want a change", changed, err)
	}
	if machine := effective("a reset"); machine.NameOverride != "" || machine.EffectiveName() != "ci-01" {
		t.Errorf("after a reset: %+v, want no override over ci-01", machine)
	}
	// Clearing an already-clear override is not a change, so a double-click does not re-broadcast.
	if changed, err := registry.SetMachineNameOverride(ctx, "m-1", ""); err != nil || changed {
		t.Errorf("clearing an absent override = %v, %v; want no change", changed, err)
	}

	// A machine that does not exist is not an error -- it is an UPDATE that matched no row, which is
	// exactly what an uplink for an identity nobody enrolled should produce.
	if changed, err := registry.SetMachineDefaultName(ctx, "m-nobody", "ghost"); err != nil || changed {
		t.Errorf("naming an unknown machine = %v, %v; want no change and no error", changed, err)
	}
}

// The list read resolves the override too, so `GET /machines` and a single read cannot disagree.
func TestTheStoreListsMachinesUnderTheirOverride(t *testing.T) {
	store, registry, dsn, ctx := newTestPostgresStores(t, "machine_names_list")
	dbtest.SeedUser(t, dsn, "u-owner", "Owner", "")
	dbtest.SeedMachine(t, dsn, "m-1", "pk-m-1", "dev-box", "u-owner", "")

	if _, err := registry.SetMachineNameOverride(ctx, "m-1", "the loud one"); err != nil {
		t.Fatalf("SetMachineNameOverride: %v", err)
	}
	machines, err := store.ListMachinesForUser(ctx, "u-owner")
	if err != nil {
		t.Fatalf("ListMachinesForUser: %v", err)
	}
	if len(machines) != 1 {
		t.Fatalf("listed %d machines, want 1", len(machines))
	}
	if machines[0].EffectiveName() != "the loud one" || machines[0].Name != "dev-box" {
		t.Errorf("listed %+v, want the override resolved over the enrolled default", machines[0])
	}
}
