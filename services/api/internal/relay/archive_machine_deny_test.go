package relay

import (
	"bytes"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/db"
	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

/*
Issue #139, owner decision of 2026-10-26: **a machine-level deny also covers that machine's
archives.**

Every archive route used to resolve a *workspace* scope (only `/contents` and `/fork` named the
source machine), so a workspace admin the machine's owner had denied could still read an archive's
metadata, advance its key epoch -- which sends `session.rotate-key` to that very machine -- and
deposit org wraps. These cases walk every route against Postgres, through the real lattice reads,
for the five callers the decision is about:

 1. a member with an explicit `denied` share: refused;
 2. a member whose role the grid sets to `none`: refused;
 3. somebody the grid sets to `none` but who holds a by-name grant: admitted, then subject to the
    same workspace rules as before;
 4. the machine's owner: admitted;
 5. a workspace admin the machine denies: refused.

"Refused" is the concealing 404, byte-identical to the answer for an archive that does not exist,
and with nothing written and nothing sent to the machine.

Mutation check: drop the machineAdmits call from findArchive and cases 1, 2 and 5 go red on every
route except create and fork (the admin is refused nowhere else; the grid-`none` member reads
metadata); drop it from createArchive and the create cases go red.
*/

// denyWorld:
//
//	workspace w1 (archiving on): u_wsowner owner, u_admin admin, u_member member,
//	                             u_mowner member (owns m1 and the archive)
//	machine  m1 in w1, owned by u_mowner, shared, default grid
//	session  s1 on m1, archived with machineId m1
//	u_stranger is in nothing
type denyWorld struct {
	dsn      string
	server   *httptest.Server
	archives *PostgresArchiveStore
	emitter  *recordingEmitter
	archive  SessionArchive
}

func newDenyWorld(t *testing.T, name string) *denyWorld {
	t.Helper()
	dsn := dbtest.FreshDatabase(t, name)
	dbtest.CreateIdentityTables(t, dsn)
	dbtest.CreateRecoveryTables(t, dsn)
	dbtest.CreateRelayTables(t, dsn)
	dbtest.CreateArchiveTables(t, dsn)
	for _, id := range []string{"u_wsowner", "u_admin", "u_member", "u_mowner", "u_stranger"} {
		dbtest.SeedUser(t, dsn, id, id, id+"@example.test")
	}
	dbtest.SetUserRecoveryKey(t, dsn, "u_mowner", "owner-pk", "owner-wrap")
	dbtest.SeedWorkspace(t, dsn, "w1", "Workspace One")
	dbtest.EnableWorkspaceArchive(t, dsn, "w1", "org-pk")
	dbtest.SeedWorkspaceMember(t, dsn, "w1", "u_wsowner", "owner")
	dbtest.SeedWorkspaceMember(t, dsn, "w1", "u_admin", "admin")
	dbtest.SeedWorkspaceMember(t, dsn, "w1", "u_member", "member")
	dbtest.SeedWorkspaceMember(t, dsn, "w1", "u_mowner", "member")
	dbtest.SeedSharedMachine(t, dsn, "m1", "pk-m1", "Machine One", "u_mowner", "w1")
	dbtest.SeedSession(t, dsn, "s1", "m1", "")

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
	archives := NewPostgresArchiveStore(database)
	world := &denyWorld{dsn: dsn, archives: archives, emitter: &recordingEmitter{}}

	routes, err := NewArchiveRoutes(ArchiveConfig{
		Store: store, Fence: registry, Archives: archives,
		Verifier: tokenAsPrincipal{}, Emitter: world.emitter, Storage: testStorage(t, "http://127.0.0.1:9000"),
		Logger: slog.New(slog.DiscardHandler),
		Now:    func() time.Time { return time.Unix(0, 0).UTC() },
	})
	if err != nil {
		t.Fatalf("NewArchiveRoutes: %v", err)
	}
	mux := http.NewServeMux()
	routes.register(mux)
	world.server = httptest.NewServer(mux)
	t.Cleanup(world.server.Close)

	world.archive, err = archives.CreateSessionArchive(ctx, CreateArchiveInput{
		SessionID: "s1", WorkspaceID: "w1", OwnerUserID: "u_mowner",
		MachineID: pointer("m1"), Vendor: VendorClaude,
	})
	if err != nil {
		t.Fatalf("CreateSessionArchive: %v", err)
	}
	return world
}

func (w *denyWorld) call(t *testing.T, method, path, caller string, body any) (int, []byte) {
	t.Helper()
	status, _, raw := (&archiveHarness{server: w.server}).callRaw(t, method, path, caller, body)
	return status, raw
}

// archiveRoute is one request against s1. Ordered so that what an admitted caller does on one route
// leaves the next one answerable: the chunk and projection confirms follow their registrations, and
// PATCH -- which ends the archive -- comes last.
type archiveRoute struct {
	name, method, path string
	body               any
}

// The create names createOwner as the archive's owner: the caller themself when the case is about
// concealment, so the workspace rule "only a manager files an archive for somebody else" -- which
// answers 403 whether or not the archive exists -- is not what refuses them.
func archiveRoutesFor(sessionID, createOwner string) []archiveRoute {
	base := "/archives/" + sessionID
	return []archiveRoute{
		{"GET", http.MethodGet, base, nil},
		{"contents", http.MethodGet, base + "/contents", nil},
		{"keywraps(org)", http.MethodPost, base + "/keywraps",
			map[string]any{"recipient": "org", "boxed": "b", "nonce": "n", "senderPublicKey": "p"}},
		{"keywraps(owner)", http.MethodPost, base + "/keywraps",
			map[string]any{"recipient": "owner", "boxed": "b", "nonce": "n", "senderPublicKey": "p"}},
		{"rotate-key", http.MethodPost, base + "/rotate-key", nil},
		{"chunks", http.MethodPost, base + "/chunks", map[string]any{"index": 0}},
		{"chunk confirm", http.MethodPut, base + "/chunks/0", map[string]any{"nonce": "n", "size": 1}},
		{"projections", http.MethodPost, base + "/projections", map[string]any{"revision": 1}},
		{"projection confirm", http.MethodPut, base + "/projections/1", map[string]any{"nonce": "n", "size": 1}},
		{"fork", http.MethodPost, base + "/fork",
			map[string]any{"targetMachineId": "m1", "newSessionId": "s-fork-" + sessionID, "cwd": "/repo"}},
		{"create (idempotent)", http.MethodPost, "/archives",
			map[string]any{"sessionId": sessionID, "workspaceId": "w1", "ownerUserId": createOwner, "vendor": "claude"}},
		{"PATCH", http.MethodPatch, base, map[string]any{"status": "failed"}},
	}
}

// assertConcealedEverywhere asserts every route answers the caller exactly what a missing archive
// answers, and that nothing reached the machine or the database.
func (w *denyWorld) assertConcealedEverywhere(t *testing.T, caller string) {
	t.Helper()
	missStatus, miss := w.call(t, http.MethodGet, "/archives/s-no-such-archive", caller, nil)
	if missStatus != http.StatusNotFound {
		t.Fatalf("a missing archive answered %d", missStatus)
	}
	for _, route := range archiveRoutesFor("s1", caller) {
		status, raw := w.call(t, route.method, route.path, caller, route.body)
		if status != http.StatusNotFound || !bytes.Equal(raw, miss) {
			t.Errorf("%s as %s = %d %s, want the 404 a missing archive gets (%s)", route.name, caller, status, raw, miss)
		}
	}
	if rotations := w.emitter.seen("session.rotate-key"); len(rotations) != 0 {
		t.Errorf("a refused rotation still reached the machine: %+v", rotations)
	}
	if forks := w.emitter.seen("session.fork"); len(forks) != 0 {
		t.Errorf("a refused fork still reached the machine: %+v", forks)
	}
	ctx := relayTestContext(t)
	for _, recipient := range []ArchiveKeyWrapRecipient{WrapOrg, WrapOwner} {
		if _, err := w.archives.FindArchiveKeyWrap(ctx, w.archive.ID, recipient, 0); !errors.Is(err, ErrNotFound) {
			t.Errorf("a refused caller deposited a %s wrap (%v)", recipient, err)
		}
	}
	row, err := w.archives.FindSessionArchive(ctx, "s1")
	if err != nil {
		t.Fatalf("FindSessionArchive: %v", err)
	}
	if row.CurrentKeyID != 0 || row.Status != ArchiveActive || row.ChunkCount != 0 {
		t.Errorf("a refused caller changed the archive: %+v", row)
	}
}

// assertAdmitted asserts every route answers the caller what the workspace rules give them, with the
// machine gate passed: want maps a route name to its status, and a route not named must be 200.
func (w *denyWorld) assertAdmitted(t *testing.T, caller string, want map[string]int) {
	t.Helper()
	for _, route := range archiveRoutesFor("s1", "u_mowner") {
		expected, ok := want[route.name]
		if !ok {
			expected = http.StatusOK
		}
		if status, raw := w.call(t, route.method, route.path, caller, route.body); status != expected {
			t.Errorf("%s as %s = %d %s, want %d", route.name, caller, status, raw, expected)
		}
	}
}

// Case 1: an explicit `denied` share on an ordinary member. Before #139 they read the metadata.
func TestAMemberTheMachineDeniesCannotReachItsArchive(t *testing.T) {
	world := newDenyWorld(t, "archive_deny_member")
	dbtest.SeedShare(t, world.dsn, "m1", "u_member", "denied")
	world.assertConcealedEverywhere(t, "u_member")
}

// Case 2: the grid sets `member` to `none` and nothing names the member.
func TestAMemberTheGridSetsToNoneCannotReachItsArchive(t *testing.T) {
	world := newDenyWorld(t, "archive_deny_grid")
	dbtest.SeedMachineRolePolicy(t, world.dsn, "m1", "member", "none")
	world.assertConcealedEverywhere(t, "u_member")
}

// Case 3: a by-name grant overrides a grid `none`, because the two sections union. The gate admits
// the person, and from there the workspace rules decide exactly as they did before #139.
func TestAByNameGrantOverridesAGridNoneForArchives(t *testing.T) {
	t.Run("an admin with a by-name Write manages the archive", func(t *testing.T) {
		world := newDenyWorld(t, "archive_deny_override_admin")
		dbtest.SeedMachineRolePolicy(t, world.dsn, "m1", "admin", "none")
		dbtest.SeedShare(t, world.dsn, "m1", "u_admin", "collaborator")
		world.assertAdmitted(t, "u_admin", nil)
		if rotations := world.emitter.seen("session.rotate-key"); len(rotations) != 1 {
			t.Errorf("the admitted admin's rotation reached the machine %d times, want 1", len(rotations))
		}
	})
	t.Run("a member with a by-name Read reads it and no more", func(t *testing.T) {
		world := newDenyWorld(t, "archive_deny_override_member")
		dbtest.SeedMachineRolePolicy(t, world.dsn, "m1", "member", "none")
		dbtest.SeedShare(t, world.dsn, "m1", "u_member", "observer")
		// 403s, not 404s: the archive is visible to them, and the refusals are the workspace rules
		// every archive route applied before #139 -- a plain member may not manage another user's
		// archive, and may not fork onto a machine they hold Read on.
		world.assertAdmitted(t, "u_member", map[string]int{
			"keywraps(org)":       http.StatusForbidden,
			"keywraps(owner)":     http.StatusForbidden,
			"rotate-key":          http.StatusForbidden,
			"chunks":              http.StatusForbidden,
			"chunk confirm":       http.StatusForbidden,
			"projections":         http.StatusForbidden,
			"projection confirm":  http.StatusForbidden,
			"fork":                http.StatusForbidden,
			"create (idempotent)": http.StatusForbidden,
			"PATCH":               http.StatusForbidden,
		})
	})
}

// Case 4: the machine's owner, whose own workspace role the grid sets to `none`. Ownership is
// checked before the grid, so they are never locked out of their own host's archives.
func TestTheMachineOwnerAlwaysReachesItsArchives(t *testing.T) {
	world := newDenyWorld(t, "archive_deny_owner")
	dbtest.SeedMachineRolePolicy(t, world.dsn, "m1", "member", "none")
	world.assertAdmitted(t, "u_mowner", map[string]int{
		// The org wrap is a workspace manager's to deposit, and the owner is a plain member.
		"keywraps(org)": http.StatusForbidden,
	})
}

// Case 5, the exploit the decision closes: a workspace admin the machine's owner denied. Before
// #139 they read the metadata, rotated the key -- sending `session.rotate-key` to the machine that
// denies them -- and deposited org and owner wraps.
func TestAWorkspaceAdminTheMachineDeniesCannotReachItsArchive(t *testing.T) {
	for _, caller := range []struct{ userID, role string }{{"u_admin", "admin"}, {"u_wsowner", "owner"}} {
		t.Run(caller.role, func(t *testing.T) {
			world := newDenyWorld(t, "archive_deny_ws"+caller.role)
			dbtest.SeedShare(t, world.dsn, "m1", caller.userID, "denied")
			world.assertConcealedEverywhere(t, caller.userID)
		})
	}
}

// A user the machine denies cannot file an archive for one of its sessions either -- not by naming
// the machine, and not by naming another machine (or none) while the live Session says otherwise.
func TestAUserTheMachineDeniesCannotCreateAnArchiveForIt(t *testing.T) {
	world := newDenyWorld(t, "archive_deny_create")
	dbtest.SeedShare(t, world.dsn, "m1", "u_admin", "denied")
	dbtest.SeedSharedMachine(t, world.dsn, "m2", "pk-m2", "Machine Two", "u_admin", "w1")
	dbtest.SeedSession(t, world.dsn, "s-new", "m1", "")

	for _, machineID := range []any{"m1", "m2", nil} {
		body := map[string]any{"sessionId": "s-new", "workspaceId": "w1", "ownerUserId": "u_admin", "vendor": "claude"}
		if machineID != nil {
			body["machineId"] = machineID
		}
		if status, raw := world.call(t, http.MethodPost, "/archives", "u_admin", body); status != http.StatusNotFound {
			t.Errorf("create naming machine %v by an admin m1 denies = %d %s, want 404", machineID, status, raw)
		}
	}
	if _, err := world.archives.FindSessionArchive(relayTestContext(t), "s-new"); !errors.Is(err, ErrNotFound) {
		t.Errorf("a refused create still wrote a row (%v)", err)
	}
	// The idempotent create hands back an existing row, which is a metadata read. Here the row names
	// m1, no live Session says so, and the request names m2 -- which the admin owns -- so only a gate
	// on the row that came back stands between them and m1's archive.
	if _, err := world.archives.CreateSessionArchive(relayTestContext(t), CreateArchiveInput{
		SessionID: "s-orphan", WorkspaceID: "w1", OwnerUserID: "u_mowner",
		MachineID: pointer("m1"), Vendor: VendorClaude,
	}); err != nil {
		t.Fatalf("CreateSessionArchive: %v", err)
	}
	orphan := map[string]any{"sessionId": "s-orphan", "workspaceId": "w1", "ownerUserId": "u_mowner", "machineId": "m2", "vendor": "claude"}
	if status, raw := world.call(t, http.MethodPost, "/archives", "u_admin", orphan); status != http.StatusNotFound {
		t.Errorf("an idempotent create handed an admin m1 denies its archive = %d %s, want 404", status, raw)
	}
	// The machine's owner files it as before.
	body := map[string]any{"sessionId": "s-new", "workspaceId": "w1", "ownerUserId": "u_mowner", "machineId": "m1", "vendor": "claude"}
	if status, raw := world.call(t, http.MethodPost, "/archives", "u_mowner", body); status != http.StatusOK {
		t.Errorf("the machine owner's create = %d %s", status, raw)
	}
}

// An archive with no recorded machine. While the live Session still names one, that machine's
// permissions apply; when nothing names one, the workspace role decides, as it did before #139 --
// see machineAdmits for why that and not "refuse every non-owner".
func TestAnArchiveWithNoRecordedMachine(t *testing.T) {
	world := newDenyWorld(t, "archive_deny_nomachine")
	ctx := relayTestContext(t)
	dbtest.SeedShare(t, world.dsn, "m1", "u_admin", "denied")
	dbtest.SeedSession(t, world.dsn, "s-live", "m1", "")
	for _, sessionID := range []string{"s-live", "s-legacy"} {
		if _, err := world.archives.CreateSessionArchive(ctx, CreateArchiveInput{
			SessionID: sessionID, WorkspaceID: "w1", OwnerUserID: "u_mowner", Vendor: VendorClaude,
		}); err != nil {
			t.Fatalf("CreateSessionArchive(%s): %v", sessionID, err)
		}
	}

	if status, raw := world.call(t, http.MethodGet, "/archives/s-live", "u_admin", nil); status != http.StatusNotFound {
		t.Errorf("an admin the live session's machine denies read it = %d %s, want 404", status, raw)
	}
	if status, raw := world.call(t, http.MethodPost, "/archives/s-live/rotate-key", "u_admin", nil); status != http.StatusNotFound {
		t.Errorf("an admin the live session's machine denies rotated it = %d %s, want 404", status, raw)
	}
	if status, raw := world.call(t, http.MethodGet, "/archives/s-legacy", "u_admin", nil); status != http.StatusOK {
		t.Errorf("an admin read a legacy archive with no machine = %d %s, want 200 by the workspace role", status, raw)
	}
	if status, raw := world.call(t, http.MethodGet, "/archives/s-legacy", "u_stranger", nil); status != http.StatusNotFound {
		t.Errorf("a stranger read a legacy archive = %d %s, want 404", status, raw)
	}
}

// The row records the machine that was authorized. Without this an admitted caller could file the
// archive under another machine, or under none, and a deny the real producer issued afterwards would
// never reach it (review finding, #139).
func TestACreateRecordsTheLiveSessionsMachine(t *testing.T) {
	world := newDenyWorld(t, "archive_deny_records")
	dbtest.SeedSharedMachine(t, world.dsn, "m2", "pk-m2", "Machine Two", "u_mowner", "w1")
	dbtest.SeedSession(t, world.dsn, "s-a", "m1", "")
	dbtest.SeedSession(t, world.dsn, "s-b", "m1", "")

	// Naming a machine the session does not run on is refused, even though both admit the caller.
	conflicting := map[string]any{"sessionId": "s-a", "workspaceId": "w1", "ownerUserId": "u_mowner", "machineId": "m2", "vendor": "claude"}
	if status, raw := world.call(t, http.MethodPost, "/archives", "u_mowner", conflicting); status != http.StatusNotFound {
		t.Errorf("a create naming the wrong machine = %d %s, want 404", status, raw)
	}
	// Naming none records the live Session's.
	unnamed := map[string]any{"sessionId": "s-b", "workspaceId": "w1", "ownerUserId": "u_mowner", "vendor": "claude"}
	if status, raw := world.call(t, http.MethodPost, "/archives", "u_mowner", unnamed); status != http.StatusOK {
		t.Fatalf("a create naming no machine = %d %s", status, raw)
	}
	row, err := world.archives.FindSessionArchive(relayTestContext(t), "s-b")
	if err != nil {
		t.Fatalf("FindSessionArchive: %v", err)
	}
	if row.MachineID == nil || *row.MachineID != "m1" {
		t.Errorf("the archive recorded machine %v, want m1", row.MachineID)
	}
	// So a later deny on m1 reaches it once the Session is gone.
	dbtest.SeedShare(t, world.dsn, "m1", "u_admin", "denied")
	backdate(t, world.dsn, `DELETE FROM public."Session" WHERE "id" = $1`, "s-b")
	if status, raw := world.call(t, http.MethodGet, "/archives/s-b", "u_admin", nil); status != http.StatusNotFound {
		t.Errorf("an admin m1 denies read its archive after the session ended = %d %s, want 404", status, raw)
	}
}

// `/contents?grantMachineId=` names a machine whose grants to hand back. A machine that denies the
// caller is not consulted, or this would be a second door to what `/machines/{id}/keys` refuses.
func TestContentsDoNotServeGrantsFromAMachineThatDeniesTheCaller(t *testing.T) {
	world := newDenyWorld(t, "archive_deny_grants")
	dbtest.SeedSharedMachine(t, world.dsn, "m2", "pk-m2", "Machine Two", "u_mowner", "w1")
	dbtest.SeedKeyGrant(t, world.dsn, "m2", "session", "s-secret", "u_admin", 0, "boxed-secret", "n", "spk")
	path := "/archives/s1/contents?grantMachineId=m2&grantSessionId=s-secret"
	// Unwraps are gathered only for epochs a confirmed chunk spans, so confirm one at epoch 0.
	for _, step := range []struct {
		method, path string
		body         any
	}{
		{http.MethodPost, "/archives/s1/chunks", map[string]any{"index": 0}},
		{http.MethodPut, "/archives/s1/chunks/0", map[string]any{"nonce": "n", "size": 1}},
	} {
		if status, raw := world.call(t, step.method, step.path, "u_mowner", step.body); status != http.StatusOK {
			t.Fatalf("%s %s = %d %s", step.method, step.path, status, raw)
		}
	}

	_, before := world.call(t, http.MethodGet, path, "u_admin", nil)
	if !bytes.Contains(before, []byte("boxed-secret")) {
		t.Fatalf("precondition: an admitted admin is served their own grant: %s", before)
	}
	dbtest.SeedShare(t, world.dsn, "m2", "u_admin", "denied")
	status, after := world.call(t, http.MethodGet, path, "u_admin", nil)
	if status != http.StatusOK {
		t.Fatalf("contents of an archive the admin may read = %d %s", status, after)
	}
	if bytes.Contains(after, []byte("boxed-secret")) {
		t.Errorf("a grant from a machine that denies the caller was served: %s", after)
	}
}

// The fork's target gate, with a source the caller may read: the source gate must not be what
// refuses them, or this case would prove nothing about the target.
func TestAForkOntoAMachineThatDeniesTheCallerIsRefused(t *testing.T) {
	world := newDenyWorld(t, "archive_deny_fork_target")
	dbtest.SeedSharedMachine(t, world.dsn, "m2", "pk-m2", "Machine Two", "u_mowner", "w1")
	dbtest.SeedShare(t, world.dsn, "m2", "u_admin", "denied")
	body := map[string]any{"targetMachineId": "m2", "newSessionId": "s-fork-m2", "cwd": "/repo"}
	if status, raw := world.call(t, http.MethodPost, "/archives/s1/fork", "u_admin", body); status != http.StatusForbidden {
		t.Errorf("a fork onto a machine that denies the admin = %d %s, want 403", status, raw)
	}
	if status, raw := world.call(t, http.MethodGet, "/archives/s1", "u_admin", nil); status != http.StatusOK {
		t.Errorf("precondition: the admin reads the source = %d %s", status, raw)
	}
	if forks := world.emitter.seen("session.fork"); len(forks) != 0 {
		t.Errorf("a refused fork reached a machine: %+v", forks)
	}
}
