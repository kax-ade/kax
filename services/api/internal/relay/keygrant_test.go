package relay

import (
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/db"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/dbtest"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/tokens"
)

// `uplink.key.grant`: the write, the address, and the one check that makes it safe.

func keyGrantPayload(grant map[string]any) map[string]any {
	return map[string]any{"type": "uplink.key.grant", "grant": grant}
}

// A grant is stored and handed to the grantee's own room -- and to nobody else's.
//
// The negative half is the one worth having: a grant carries key material for one person, and
// everyone who may see the machine is a far larger set. Addressing it at the machine's rooms would
// be the same class of defect the registry rooms exist to prevent.
func TestKeyGrantReachesTheGranteeAlone(t *testing.T) {
	t.Parallel()

	fixture := testFixture()
	fixture.Shares = []FixtureShare{{MachineID: testMachine, UserID: testStranger, Role: ShareObserver}}
	h := newHarness(t, fixture, nil)

	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h-owner")
	// A sharee of the same machine: entitled to see it, not entitled to this key.
	sharee := h.dial(t)
	sharee.hello(h.token(t, tokens.KindUser, testStranger), "h-sharee")
	// Both halves of this case are about `user:<id>` membership, and `hello` does not establish it
	// -- see awaitAttached. Without the wait the positive half races the owner's own read loop and
	// the negative half can pass because the sharee was not in any room yet, which is not the
	// reason this test claims.
	owner.awaitAttached("attach-owner")
	sharee.awaitAttached("attach-sharee")

	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h-machine")

	machine.sendJSON("uplink", "", keyGrantPayload(map[string]any{
		"scope": "machine", "machineId": testMachine, "granteeUserId": testOwner,
		"boxedKey": "boxed", "nonce": "n", "senderPublicKey": "pk", "keyId": 3,
	}))

	envelope := owner.next(2 * time.Second)
	if envelope.Type != "key.grant" {
		t.Fatalf("expected key.grant, got %+v", envelope)
	}
	var received keyGrantEvent
	if err := json.Unmarshal(envelope.Data, &received); err != nil {
		t.Fatalf("cannot read the key.grant payload %s: %v", envelope.Data, err)
	}
	if received.Type != "key.grant" || received.Grant.BoxedKey != "boxed" || received.Grant.Epoch() != 3 {
		t.Errorf("key.grant = %+v, want the grant as sent", received)
	}
	// `sessionId` is absent on a machine-scoped grant and must stay absent on the wire: `""` is a
	// different value to a client that keys its grants by session.
	if received.Grant.SessionID != nil {
		t.Errorf("sessionId = %v, want it omitted for a machine-scoped grant", *received.Grant.SessionID)
	}

	sharee.expectNothing(300 * time.Millisecond)

	stored := h.registry(t).listKeyGrants(testMachine, testOwner)
	if len(stored) != 1 || stored[0].BoxedKey != "boxed" {
		t.Fatalf("stored grants = %+v, want the one just sent", stored)
	}
}

// A grant naming another machine is dropped: nothing written, nobody told.
//
// This is the reparenting check (#101) in its third place, after `onMachineFrame` and
// `upsertSession`. Without it any enrolled machine could write into another machine's grant list
// and hand a `key.grant` naming that machine to whoever it liked.
func TestKeyGrantForAnotherMachineIsDropped(t *testing.T) {
	t.Parallel()

	fixture := testFixture()
	fixture.Machines = append(fixture.Machines, FixtureMachine{ID: "m-victim", OwnerUserID: testOwner, Shared: true})
	h := newHarness(t, fixture, nil)

	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h-owner")
	// So the silence below is the reparenting check working rather than a room this connection had
	// not joined yet. See awaitAttached.
	owner.awaitAttached("attach-owner")
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h-machine")

	machine.sendJSON("uplink", "", keyGrantPayload(map[string]any{
		"scope": "machine", "machineId": "m-victim", "granteeUserId": testOwner,
		"boxedKey": "planted", "nonce": "n", "senderPublicKey": "pk",
	}))
	// The sender's half of the same problem: the grantee being attached says nothing about the relay
	// having *handled* the grant, and a 300ms silence window would otherwise be satisfied by a grant
	// still sitting in the socket. One connection's messages are dispatched strictly in order, so an
	// ack for a request sent after the grant proves the grant was already dropped or delivered. See
	// uplinkBarrier.
	machine.uplinkBarrier("drain-machine")

	owner.expectNothing(300 * time.Millisecond)
	if stored := h.registry(t).listKeyGrants("m-victim", testOwner); len(stored) != 0 {
		t.Fatalf("a grant was written for another machine: %+v", stored)
	}
}

// A rotation **adds** a grant. It does not replace one.
//
// `keyId` is part of `KeyGrant`'s primary key precisely so a grantee present across a rotation
// keeps a key for every epoch they had access to. A store that collapsed them would leave this
// person holding only the newest key and unable to open any chunk written before it -- silently,
// and only discoverable much later.
func TestKeyGrantRotationAddsRatherThanReplaces(t *testing.T) {
	t.Parallel()

	h := newHarness(t, testFixture(), nil)
	machine := h.dial(t)
	machine.hello(h.token(t, tokens.KindMachine, testMachine), "h-machine")
	owner := h.dial(t)
	owner.hello(h.token(t, tokens.KindUser, testOwner), "h-owner")
	// Each grant below is addressed at `user:u-owner`, which is joined after `ready` and from this
	// connection's own goroutine -- so wait for the join rather than for the 2s deadline, which is
	// all a missed one would look like. See awaitAttached.
	owner.awaitAttached("attach-owner")

	for _, epoch := range []int{0, 1, 2} {
		machine.sendJSON("uplink", "", keyGrantPayload(map[string]any{
			"scope": "session", "machineId": testMachine, "sessionId": testSession,
			"granteeUserId": testOwner, "boxedKey": "k", "nonce": "n", "senderPublicKey": "pk",
			"keyId": epoch,
		}))
		owner.next(2 * time.Second)
	}

	stored := h.registry(t).listKeyGrants(testMachine, testOwner)
	if len(stored) != 3 {
		t.Fatalf("stored %d grants after two rotations, want 3 (one per epoch): %+v", len(stored), stored)
	}
	for i, grant := range stored {
		if grant.Epoch() != i {
			t.Errorf("grant %d is at epoch %d, want %d", i, grant.Epoch(), i)
		}
	}
}

// registry is the fixture write side of a harness, for the assertions above.
func (h *harness) registry(t *testing.T) *FixtureRegistryStore {
	t.Helper()
	store, ok := h.relay.registry.(*FixtureRegistryStore)
	if !ok {
		t.Fatalf("this harness is not backed by a fixture registry")
	}
	return store
}

// The SQL half of the same invariant, against a real Postgres.
//
// The fixture store reproduces the composite key by hand, so it proves the *rule* and nothing about
// the statement. This proves the statement: that the ON CONFLICT target is the whole primary key,
// so a second epoch inserts rather than updating, and that a re-sent grant at the same epoch
// updates rather than duplicating.
func TestPostgresUpsertKeyGrantKeepsOneRowPerEpoch(t *testing.T) {
	dsn := dbtest.FreshDatabase(t, "key_grants")
	dbtest.CreateIdentityTables(t, dsn)
	dbtest.CreateRecoveryTables(t, dsn)
	dbtest.CreateRelayTables(t, dsn)
	dbtest.SeedUser(t, dsn, "u-owner", "Owner", "")
	dbtest.SeedUser(t, dsn, "u-grantee", "Grantee", "")
	dbtest.SeedMachine(t, dsn, "m-1", "pk-m-1", "dev-box", "u-owner", "")

	ctx := relayTestContext(t)
	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: "api"})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	_, registry := NewPostgresStores(database)

	grant := KeyGrant{
		Scope: "session", MachineID: "m-1", SessionID: pointer("s-1"), GranteeUserID: "u-grantee",
		BoxedKey: "epoch-0", Nonce: "n", SenderPubKey: "pk",
	}
	if err := registry.UpsertKeyGrant(ctx, "m-1", grant); err != nil {
		t.Fatalf("UpsertKeyGrant: %v", err)
	}
	// The same epoch again, with fresh material: an update, not a second row.
	grant.BoxedKey = "epoch-0-again"
	if err := registry.UpsertKeyGrant(ctx, "m-1", grant); err != nil {
		t.Fatalf("UpsertKeyGrant (same epoch): %v", err)
	}
	// A rotation: a new row beside the old one.
	rotated := grant
	rotated.KeyID = pointer(7)
	rotated.BoxedKey = "epoch-7"
	if err := registry.UpsertKeyGrant(ctx, "m-1", rotated); err != nil {
		t.Fatalf("UpsertKeyGrant (rotated): %v", err)
	}

	rows, err := database.Reader.QueryContext(ctx,
		`SELECT "keyId", "boxedKey", "sessionId", "granteeDeviceId"
		 FROM public."KeyGrant" WHERE "machineId" = $1 AND "granteeUserId" = $2
		 ORDER BY "keyId" ASC`, "m-1", "u-grantee")
	if err != nil {
		t.Fatalf("reading the grants back: %v", err)
	}
	defer func() { _ = rows.Close() }()

	type row struct {
		keyID           int
		boxedKey        string
		sessionID       string
		granteeDeviceID string
	}
	var read []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.keyID, &r.boxedKey, &r.sessionID, &r.granteeDeviceID); err != nil {
			t.Fatalf("scanning a grant: %v", err)
		}
		read = append(read, r)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("reading the grants: %v", err)
	}

	want := []row{
		{keyID: 0, boxedKey: "epoch-0-again", sessionID: "s-1", granteeDeviceID: ""},
		{keyID: 7, boxedKey: "epoch-7", sessionID: "s-1", granteeDeviceID: ""},
	}
	if len(read) != len(want) {
		t.Fatalf("read %d grants, want %d: %+v", len(read), len(want), read)
	}
	for i := range want {
		if read[i] != want[i] {
			t.Errorf("grant %d = %+v, want %+v", i, read[i], want[i])
		}
	}
}

// A machine-scoped grant with no session id lands on the `”` row, which is what the column defaults
// to and what the TypeScript store writes. Absent and `""` must be one row, or a rotation of a
// machine-scoped key would write a second grant nothing reads.
func TestPostgresUpsertKeyGrantStoresAnAbsentSessionAsEmpty(t *testing.T) {
	dsn := dbtest.FreshDatabase(t, "key_grants_machine_scope")
	dbtest.CreateIdentityTables(t, dsn)
	dbtest.CreateRecoveryTables(t, dsn)
	dbtest.CreateRelayTables(t, dsn)
	dbtest.SeedUser(t, dsn, "u-owner", "Owner", "")
	dbtest.SeedMachine(t, dsn, "m-1", "pk-m-1", "dev-box", "u-owner", "")

	ctx := relayTestContext(t)
	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: "api"})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	_, registry := NewPostgresStores(database)

	grant := KeyGrant{
		Scope: "machine", MachineID: "m-1", GranteeUserID: "u-owner",
		BoxedKey: "k", Nonce: "n", SenderPubKey: "pk",
	}
	if err := registry.UpsertKeyGrant(ctx, "m-1", grant); err != nil {
		t.Fatalf("UpsertKeyGrant: %v", err)
	}
	if err := registry.UpsertKeyGrant(ctx, "m-1", grant); err != nil {
		t.Fatalf("UpsertKeyGrant (repeat): %v", err)
	}

	var count int
	if err := database.Reader.QueryRowContext(ctx,
		`SELECT count(*) FROM public."KeyGrant" WHERE "machineId" = $1 AND "sessionId" = ''`,
		"m-1").Scan(&count); err != nil {
		t.Fatalf("counting the grants: %v", err)
	}
	if count != 1 {
		t.Errorf("a repeated machine-scoped grant produced %d rows, want 1", count)
	}
}

// **The containment test.** `POST /machines/:id/key-grants` checks `grant.machineId === :id` at
// `app.ts:1744` and `upsertKeyGrant` (`store-prisma.ts:1152`) validates nothing -- the third of the
// three store methods the authorization matrix §B.3 "Twelfth" names as looking complete while the
// only guard lives in a handler.
//
// It is a real capability, not a theoretical one: the payload names its own subject, so without the
// check any enrolled machine could write rows into another machine's `KeyGrant` and have the relay
// emit a `key.grant` naming that machine. The victim's `GET /machines/:id/key-grants` would then
// serve the attacker's row. The uplink handler makes the check too; this proves the store makes it
// as well, so a handler rewrite cannot lose it.
func TestPostgresUpsertKeyGrantRefusesAGrantNamingAnotherMachine(t *testing.T) {
	dsn := dbtest.FreshDatabase(t, "key_grants_containment")
	dbtest.CreateIdentityTables(t, dsn)
	dbtest.CreateRecoveryTables(t, dsn)
	dbtest.CreateRelayTables(t, dsn)
	dbtest.SeedUser(t, dsn, "u-owner", "Owner", "")
	dbtest.SeedMachine(t, dsn, "m-1", "pk-m-1", "mine", "u-owner", "")
	dbtest.SeedMachine(t, dsn, "m-2", "pk-m-2", "theirs", "u-owner", "")

	ctx := relayTestContext(t)
	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: "api"})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	_, registry := NewPostgresStores(database)

	victimsGrant := KeyGrant{
		Scope: "machine", MachineID: "m-2", GranteeUserID: "u-owner",
		BoxedKey: "k", Nonce: "n", SenderPubKey: "pk",
	}
	if err := registry.UpsertKeyGrant(ctx, "m-1", victimsGrant); !errors.Is(err, ErrScopeMismatch) {
		t.Fatalf("error is %v, want ErrScopeMismatch", err)
	}
	var count int
	if err := database.Reader.QueryRowContext(ctx,
		`SELECT count(*) FROM public."KeyGrant" WHERE "machineId" = 'm-2'`).Scan(&count); err != nil {
		t.Fatalf("counting the grants: %v", err)
	}
	if count != 0 {
		t.Errorf("%d grants were written into another machine's key list", count)
	}

	// The same grant from its own machine lands, so the refusal above is containment rather than
	// an unconditional failure.
	if err := registry.UpsertKeyGrant(ctx, "m-2", victimsGrant); err != nil {
		t.Fatalf("UpsertKeyGrant from the owning machine: %v", err)
	}
}
