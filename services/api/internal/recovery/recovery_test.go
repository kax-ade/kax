package recovery

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/db"
	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

func testContext(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)
	return ctx
}

// newRepository builds a database with both `public` fixtures applied and a Repository over
// the read-only pool -- the same wiring main.go uses.
func newRepository(t *testing.T, name string) (*Repository, string, context.Context) {
	t.Helper()
	dsn := dbtest.FreshDatabase(t, name)
	dbtest.CreateIdentityTables(t, dsn)
	dbtest.CreateRecoveryTables(t, dsn)

	ctx := testContext(t)
	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: "api"})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })

	return NewRepository(database.Reader), dsn, ctx
}

// at is a fixed instant plus n seconds, so seeded rows have distinct, ordered `createdAt`
// values and an ordering assertion is not secretly asserting on ties.
func at(n int) time.Time {
	return time.Date(2026, 8, 15, 12, 0, 0, 0, time.UTC).Add(time.Duration(n) * time.Second)
}

// --- the user recovery key ----------------------------------------------------------------

// Mirrors the relay's `getUserRecoveryKey` (store-prisma.ts), which the `code-wrap` and
// `status` routes both go through.
func TestUserKeyReadsBothBlobs(t *testing.T) {
	repo, dsn, ctx := newRepository(t, "user_key")
	dbtest.SeedUser(t, dsn, "u-1", "Ada", "ada@example.com")
	dbtest.SetUserRecoveryKey(t, dsn, "u-1", "UPK", `{"salt":"s","nonce":"n","ciphertext":"c"}`)

	key, err := repo.UserKey(ctx, "u-1")
	if err != nil {
		t.Fatalf("UserKey: %v", err)
	}
	if key.RecoveryPublicKey != "UPK" {
		t.Errorf("recoveryPublicKey %q", key.RecoveryPublicKey)
	}
	if key.RecoveryCodeWrap != `{"salt":"s","nonce":"n","ciphertext":"c"}` {
		t.Errorf("recoveryCodeWrap %q", key.RecoveryCodeWrap)
	}
}

// The relay treats a half-provisioned row as un-provisioned:
//
//	if (!row || row.recoveryPublicKey === null || row.recoveryCodeWrap === null) return null;
//
// Reproduced rather than simplified to "public key is set", because the difference decides
// whether `/auth/recovery/status` reports `provisioned` and whether `code-wrap` 404s.
func TestUserKeyTreatsAHalfProvisionedRowAsUnprovisioned(t *testing.T) {
	repo, dsn, ctx := newRepository(t, "user_key_partial")
	dbtest.SeedUser(t, dsn, "u-none", "None", "")
	dbtest.SeedUser(t, dsn, "u-key-only", "KeyOnly", "")
	dbtest.SetUserRecoveryKey(t, dsn, "u-key-only", "UPK", "")
	dbtest.SeedUser(t, dsn, "u-wrap-only", "WrapOnly", "")
	dbtest.SetUserRecoveryKey(t, dsn, "u-wrap-only", "", "WRAP")

	for _, userID := range []string{"u-none", "u-key-only", "u-wrap-only", "u-absent"} {
		t.Run(userID, func(t *testing.T) {
			if _, err := repo.UserKey(ctx, userID); !errors.Is(err, ErrNotFound) {
				t.Errorf("err %v, want ErrNotFound", err)
			}
		})
	}
}

// --- device wraps -------------------------------------------------------------------------

// Mirrors `findUserRecoveryWrap`, the composite-key lookup behind `GET /auth/recovery/wrap/:deviceId`.
func TestWrapForDeviceIsScopedToTheOwningUser(t *testing.T) {
	repo, dsn, ctx := newRepository(t, "wrap_for_device")
	dbtest.SeedUser(t, dsn, "u-1", "Ada", "")
	dbtest.SeedUser(t, dsn, "u-2", "Bob", "")
	dbtest.SeedUserRecoveryWrap(t, dsn, "u-1", "d-1", "boxed-1", "nonce-1", "sender-1")

	wrap, err := repo.WrapForDevice(ctx, "u-1", "d-1")
	if err != nil {
		t.Fatalf("WrapForDevice: %v", err)
	}
	if wrap.Boxed != "boxed-1" || wrap.Nonce != "nonce-1" || wrap.SenderPublicKey != "sender-1" {
		t.Errorf("wrap %+v", wrap)
	}

	// The primary key is (userId, deviceId), so another user asking for the same device id
	// must miss -- not read someone else's wrap.
	if _, err := repo.WrapForDevice(ctx, "u-2", "d-1"); !errors.Is(err, ErrNotFound) {
		t.Errorf("a different user read the wrap: %v", err)
	}
	if _, err := repo.WrapForDevice(ctx, "u-1", "d-absent"); !errors.Is(err, ErrNotFound) {
		t.Errorf("err %v, want ErrNotFound", err)
	}
}

// Mirrors `listUserRecoveryWraps`, which `/auth/recovery/status` reduces to a set of device ids.
func TestWrappedDeviceIDs(t *testing.T) {
	repo, dsn, ctx := newRepository(t, "wrapped_device_ids")
	dbtest.SeedUser(t, dsn, "u-1", "Ada", "")
	dbtest.SeedUser(t, dsn, "u-2", "Bob", "")
	dbtest.SeedUserRecoveryWrap(t, dsn, "u-1", "d-1", "b", "n", "s")
	dbtest.SeedUserRecoveryWrap(t, dsn, "u-1", "d-2", "b", "n", "s")
	dbtest.SeedUserRecoveryWrap(t, dsn, "u-2", "d-3", "b", "n", "s")

	ids, err := repo.WrappedDeviceIDs(ctx, "u-1")
	if err != nil {
		t.Fatalf("WrappedDeviceIDs: %v", err)
	}
	if len(ids) != 2 || !ids["d-1"] || !ids["d-2"] {
		t.Errorf("ids %v, want d-1 and d-2 only", ids)
	}

	empty, err := repo.WrappedDeviceIDs(ctx, "u-nobody")
	if err != nil {
		t.Fatalf("WrappedDeviceIDs for a stranger: %v", err)
	}
	if len(empty) != 0 {
		t.Errorf("ids %v for a user with no wraps", empty)
	}
}

// --- guardian shares ----------------------------------------------------------------------

// Ordering mirrors `listRecoveryShares`: `orderBy: { createdAt: "asc" }`. The relay's own
// "provisions and lists the caller's guardian shares" test asserts the provisioning order is
// preserved, which is what that clause buys.
func TestSharesByUserAreOrderedByCreation(t *testing.T) {
	repo, dsn, ctx := newRepository(t, "shares_by_user")
	dbtest.SeedUser(t, dsn, "u-1", "Ada", "")
	// Seeded out of order so an unordered query has to get it wrong.
	dbtest.SeedRecoveryShare(t, dsn, "s-3", "u-1", "d-3", 2, 3, "sealed-3", "n3", "k3", at(30))
	dbtest.SeedRecoveryShare(t, dsn, "s-1", "u-1", "d-1", 2, 3, "sealed-1", "n1", "k1", at(10))
	dbtest.SeedRecoveryShare(t, dsn, "s-2", "u-1", "d-2", 2, 3, "sealed-2", "n2", "k2", at(20))
	dbtest.SeedRecoveryShare(t, dsn, "s-other", "u-1", "d-1", 2, 3, "x", "x", "x", at(40))

	shares, err := repo.SharesByUser(ctx, "u-1")
	if err != nil {
		t.Fatalf("SharesByUser: %v", err)
	}
	var ids []string
	for _, share := range shares {
		ids = append(ids, share.ID)
	}
	if strings.Join(ids, ",") != "s-1,s-2,s-3,s-other" {
		t.Errorf("order %v, want creation order", ids)
	}
	if shares[0].Threshold != 2 || shares[0].TotalShares != 3 {
		t.Errorf("counts %+v", shares[0])
	}
	if shares[0].GuardianDeviceID != "d-1" || shares[0].UserID != "u-1" {
		t.Errorf("share %+v", shares[0])
	}
}

// A user with no shares must come back as an empty list, not as an error and not as nil --
// `GET /auth/recovery/shares` answers 200 with `[]` for that caller.
func TestSharesByUserIsEmptyNotNilForAStranger(t *testing.T) {
	repo, dsn, ctx := newRepository(t, "shares_empty")
	dbtest.SeedUser(t, dsn, "u-1", "Ada", "")

	shares, err := repo.SharesByUser(ctx, "u-1")
	if err != nil {
		t.Fatalf("SharesByUser: %v", err)
	}
	if shares == nil {
		t.Error("a user with no shares got nil, which marshals to JSON null rather than []")
	}
	if len(shares) != 0 {
		t.Errorf("shares %v", shares)
	}
}

// --- org shares ---------------------------------------------------------------------------

func TestOrgSharesByWorkspaceAreOrderedAndCarryTheNullableGeneration(t *testing.T) {
	repo, dsn, ctx := newRepository(t, "org_shares")
	dbtest.SeedWorkspace(t, dsn, "w-1", "Core")
	dbtest.SeedWorkspace(t, dsn, "w-2", "Other")
	dbtest.SeedOrgRecoveryShare(t, dsn, "o-2", "w-1", "OPK2", "d-2", 3, 3, "s2", "n2", "k2", at(20))
	dbtest.SeedOrgRecoveryShare(t, dsn, "o-1", "w-1", "", "d-1", 3, 3, "s1", "n1", "k1", at(10))
	dbtest.SeedOrgRecoveryShare(t, dsn, "o-3", "w-2", "OPK9", "d-9", 3, 3, "s9", "n9", "k9", at(30))

	shares, err := repo.OrgSharesByWorkspace(ctx, "w-1")
	if err != nil {
		t.Fatalf("OrgSharesByWorkspace: %v", err)
	}
	if len(shares) != 2 {
		t.Fatalf("got %d shares, want the two for w-1 only", len(shares))
	}
	if shares[0].ID != "o-1" || shares[1].ID != "o-2" {
		t.Errorf("order %q,%q, want creation order", shares[0].ID, shares[1].ID)
	}
	// A row predating key generations carries NULL, and must not become "" -- the relay omits
	// the field entirely in that case, and "" would be a different document.
	if shares[0].OrgRecoveryPublicKey.Valid {
		t.Errorf("a NULL generation scanned as valid %q", shares[0].OrgRecoveryPublicKey.String)
	}
	if !shares[1].OrgRecoveryPublicKey.Valid || shares[1].OrgRecoveryPublicKey.String != "OPK2" {
		t.Errorf("generation %+v", shares[1].OrgRecoveryPublicKey)
	}
}

// --- workspace membership -----------------------------------------------------------------

// The org-recovery routes gate on `canManage(await effectiveRole(store, userId, {workspaceId}))`.
// With only a workspace in scope, `effectiveRole` consults exactly one store method --
// `findWorkspaceMember` -- so this read is the whole of that rule. See the WorkspaceRole doc.
func TestWorkspaceRole(t *testing.T) {
	repo, dsn, ctx := newRepository(t, "workspace_role")
	dbtest.SeedUser(t, dsn, "u-owner", "Owner", "")
	dbtest.SeedUser(t, dsn, "u-member", "Member", "")
	dbtest.SeedUser(t, dsn, "u-stranger", "Stranger", "")
	dbtest.SeedWorkspace(t, dsn, "w-1", "Core")
	dbtest.SeedWorkspace(t, dsn, "w-2", "Other")
	dbtest.SeedWorkspaceMember(t, dsn, "w-1", "u-owner", "owner")
	dbtest.SeedWorkspaceMember(t, dsn, "w-1", "u-member", "member")
	dbtest.SeedWorkspaceMember(t, dsn, "w-2", "u-member", "admin")

	for _, tc := range []struct {
		workspace, user, want string
	}{
		{"w-1", "u-owner", "owner"},
		{"w-1", "u-member", "member"},
		{"w-2", "u-member", "admin"},
	} {
		got, err := repo.WorkspaceRole(ctx, tc.workspace, tc.user)
		if err != nil {
			t.Fatalf("WorkspaceRole(%s,%s): %v", tc.workspace, tc.user, err)
		}
		if string(got) != tc.want {
			t.Errorf("WorkspaceRole(%s,%s) = %q, want %q", tc.workspace, tc.user, got, tc.want)
		}
	}

	// A non-member is ErrNotFound rather than an empty role, so a caller cannot accidentally
	// compare "" against a role name and get a usable-looking answer.
	if _, err := repo.WorkspaceRole(ctx, "w-1", "u-stranger"); !errors.Is(err, ErrNotFound) {
		t.Errorf("a non-member got %v, want ErrNotFound", err)
	}
	// Membership is per workspace: the same user is an admin in w-2 and nothing in... w-1 they
	// are a member. Check the genuinely absent pair.
	if _, err := repo.WorkspaceRole(ctx, "w-2", "u-owner"); !errors.Is(err, ErrNotFound) {
		t.Errorf("a role leaked across workspaces: %v", err)
	}
}

// CanManage mirrors `canManage` in effective-role.ts exactly. It is a pure function, so it runs
// without a database -- which matters, because it is the whole authorization decision for four
// org-recovery routes.
func TestCanManageMirrorsTheRelay(t *testing.T) {
	for role, want := range map[Role]bool{
		"owner":  true,
		"admin":  true,
		"member": false,
		"viewer": false,
		// Free text in the schema: `role` has no CHECK constraint, so an unrecognised value
		// must not be treated as management.
		"Admin":        false,
		"":             false,
		"superadmin":   false,
		"owner ":       false,
		"collaborator": false,
	} {
		if got := CanManage(role); got != want {
			t.Errorf("CanManage(%q) = %v, want %v", role, got, want)
		}
	}
}

// --- the payloads are opaque --------------------------------------------------------------

// The blobs are sealed ciphertext. `cadre-api` must move them without interpreting them: the
// relay applies no format validation beyond `z.string().min(1)`, so a stricter reader here
// would reject data the relay accepted and wrote.
//
// The values below are deliberately hostile to any assumption about their shape -- not base64,
// not JSON, not valid UTF-8 boundaries at a fixed width, containing quotes and a NUL-adjacent
// control character.
func TestOpaquePayloadsRoundTripByteForByte(t *testing.T) {
	repo, dsn, ctx := newRepository(t, "opaque")
	const hostile = "not-base64!! {\"looks\":\"like json\"} \x01\x7f ünïcode ⟨⟩ %s %d ' \" \\"

	dbtest.SeedUser(t, dsn, "u-1", "Ada", "")
	dbtest.SetUserRecoveryKey(t, dsn, "u-1", hostile, hostile+"-wrap")
	dbtest.SeedUserRecoveryWrap(t, dsn, "u-1", "d-1", hostile, hostile+"-n", hostile+"-k")
	dbtest.SeedRecoveryShare(t, dsn, "s-1", "u-1", "d-1", 2, 2, hostile, hostile+"-n", hostile+"-k", at(1))
	dbtest.SeedWorkspace(t, dsn, "w-1", "Core")
	dbtest.SeedOrgRecoveryShare(t, dsn, "o-1", "w-1", hostile, "d-1", 2, 2, hostile, hostile+"-n", hostile+"-k", at(1))

	key, err := repo.UserKey(ctx, "u-1")
	if err != nil {
		t.Fatalf("UserKey: %v", err)
	}
	if key.RecoveryPublicKey != hostile || key.RecoveryCodeWrap != hostile+"-wrap" {
		t.Error("the user key blobs did not round-trip unchanged")
	}

	wrap, err := repo.WrapForDevice(ctx, "u-1", "d-1")
	if err != nil {
		t.Fatalf("WrapForDevice: %v", err)
	}
	if wrap.Boxed != hostile {
		t.Error("the boxed key did not round-trip unchanged")
	}

	shares, err := repo.SharesByUser(ctx, "u-1")
	if err != nil || len(shares) != 1 {
		t.Fatalf("SharesByUser: %v (%d shares)", err, len(shares))
	}
	if shares[0].SealedShare != hostile {
		t.Error("the sealed share did not round-trip unchanged")
	}

	orgShares, err := repo.OrgSharesByWorkspace(ctx, "w-1")
	if err != nil || len(orgShares) != 1 {
		t.Fatalf("OrgSharesByWorkspace: %v (%d shares)", err, len(orgShares))
	}
	if orgShares[0].SealedShare != hostile || orgShares[0].OrgRecoveryPublicKey.String != hostile {
		t.Error("the org share blobs did not round-trip unchanged")
	}
}

// --- read-only enforcement ----------------------------------------------------------------

// Layer 1, the same assertion internal/identity makes and for the same reason: the relay holds
// the writer generation for these tables, so a write from here would be a second writer.
// Reflection rather than a reading of the file, so a method added later fails a test.
func TestRepositoryExposesNoWriteMethods(t *testing.T) {
	repositoryType := reflect.TypeOf(&Repository{})

	readMethods := map[string]bool{
		"UserKey":              true,
		"RootWraps":            true,
		"WrapForDevice":        true,
		"WrappedDeviceIDs":     true,
		"SharesByUser":         true,
		"OrgSharesByWorkspace": true,
		"WorkspaceRole":        true,
		"SecureTierChosen":     true,
	}
	forbiddenPrefixes := []string{
		"Insert", "Create", "Update", "Delete", "Upsert", "Save", "Set", "Write",
		"Revoke", "Exec", "Begin", "Tx", "Rotate", "Consume", "Mark", "Replace",
		"Provision", "Clear", "Wrap ", "Store",
	}

	for i := 0; i < repositoryType.NumMethod(); i++ {
		name := repositoryType.Method(i).Name
		if !readMethods[name] {
			t.Errorf("Repository has an undeclared exported method %q. This package is read-only: "+
				"the relay holds the writer generation for these tables and still serves every "+
				"mutating recovery route, so a write from here would be a second writer on a "+
				"table group that has one. If %q reads, add it to readMethods; if it writes, it "+
				"does not belong in this package.", name, name)
			continue
		}
		for _, prefix := range forbiddenPrefixes {
			if strings.HasPrefix(name, prefix) {
				t.Errorf("method %q looks like a write (prefix %q)", name, prefix)
			}
		}
	}

	for i := 0; i < repositoryType.NumMethod(); i++ {
		method := repositoryType.Method(i)
		for out := 0; out < method.Type.NumOut(); out++ {
			if method.Type.Out(out).String() == "*sql.DB" {
				t.Errorf("method %q hands out the *sql.DB, so a caller can write through it", method.Name)
			}
		}
	}
}

// Layer 2: Postgres refuses the writes on this very pool, so the guarantee is not only the Go
// code's. Every statement below is one of the mutating routes this service deliberately does
// not serve, expressed as the SQL it would have to run.
func TestTheRepositorysPoolRefusesEveryRecoveryWrite(t *testing.T) {
	repo, _, ctx := newRepository(t, "recovery_readonly")

	var readOnly string
	if err := repo.reader.QueryRowContext(ctx, `SHOW default_transaction_read_only`).Scan(&readOnly); err != nil {
		t.Fatalf("SHOW default_transaction_read_only: %v", err)
	}
	if readOnly != "on" {
		t.Fatalf("default_transaction_read_only=%q, want \"on\"", readOnly)
	}

	for _, tc := range []struct{ name, statement string }{
		{"provision a recovery key",
			`UPDATE public."User" SET "recoveryPublicKey" = 'x', "recoveryCodeWrap" = 'y'`},
		{"upsert a device wrap",
			`INSERT INTO public."UserRecoveryWrap" ("userId","deviceId","boxed","nonce","senderPublicKey")
			 VALUES ('u','d','b','n','s')`},
		{"replace guardian shares", `DELETE FROM public."RecoveryShare"`},
		{"insert a guardian share",
			`INSERT INTO public."RecoveryShare"
			   ("id","userId","guardianDeviceId","threshold","totalShares","sealedShare","nonce","senderPublicKey")
			 VALUES ('s','u','d',2,2,'x','n','k')`},
		{"provision org recovery",
			`UPDATE public."Workspace" SET "recoveryMode" = 'org-key', "orgRecoveryPublicKey" = 'x'`},
		{"clear org recovery shares", `DELETE FROM public."OrgRecoveryShare"`},
		{"grant yourself an admin role",
			`INSERT INTO public."WorkspaceMember" ("workspaceId","userId","role") VALUES ('w','u','owner')`},
		{"add a column", `ALTER TABLE public."RecoveryShare" ADD COLUMN "sneaky" TEXT`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := repo.reader.ExecContext(ctx, tc.statement); err == nil {
				t.Errorf("the pool executed %q; the relay still holds the writer generation "+
					"for these tables", tc.statement)
			}
		})
	}
}

func TestWritesInAnExplicitTransactionAreAlsoRefused(t *testing.T) {
	repo, _, ctx := newRepository(t, "recovery_readonly_tx")

	tx, err := repo.reader.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("BeginTx: %v", err)
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `DELETE FROM public."RecoveryShare"`); err == nil {
		t.Error("a DELETE inside an explicit transaction on the read-only pool succeeded")
	}
}

func TestNewRepositoryRejectsANilPool(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Error("NewRepository(nil) did not panic; the failure would surface on the first query")
		}
	}()
	NewRepository(nil)
}
