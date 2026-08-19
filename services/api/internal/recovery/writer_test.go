package recovery

import (
	"context"
	"database/sql"
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/db"
	"github.com/AlayaCapybara/gear-cadre/services/api/internal/dbtest"
)

/*
The recovery write path.

Four gate tests used to open this file, and what they proved is recorded in
internal/accounts/writer_test.go rather than repeated here: until the TypeScript relay was
deleted, Do asserted a writer generation on its own transaction, and the sharpest of the four
raced a cutover against an in-flight write to prove the assertion held the row's lock for the
whole transaction rather than merely running before it. A pre-check passed every other test in
this file and failed that one. There is one writer now, so there is nothing for a generation to
fence.

What remains is the behavioural half: each write does what the relay's store method did, against
a real database, plus the structural guard at the bottom -- which still matters, because Session
handing out its transaction is what would let a write escape the request that opened it.
*/

const writerTestSchema = "api"

// newFixture builds a migrated database, the `public` fixtures, and a Writer over the read-write
// pool. The `*db.DB` comes back too, because several tests read through the reader to check what
// a write committed.
func newFixture(t *testing.T, name string) (*Writer, *db.DB, string, context.Context) {
	t.Helper()
	dsn := dbtest.FreshDatabase(t, name)
	dbtest.CreateIdentityTables(t, dsn)
	dbtest.CreateRecoveryTables(t, dsn)

	ctx := testContext(t)
	database, err := db.Open(ctx, db.Config{URL: dsn, Schema: writerTestSchema})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	if err := database.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	return NewWriter(database.Writer), database, dsn, ctx
}

// A callback failure must leave nothing behind -- which is what lets the routes reproduce the
// relay's 400/403/404/409 answers from *inside* the transaction, after the gate, without
// having to undo a partial write.
func TestACallbackErrorRollsTheWholeWriteBack(t *testing.T) {
	writer, database, dsn, ctx := newFixture(t, "wr_rollback")
	dbtest.SeedUser(t, dsn, "u-1", "Ada", "")

	sentinel := errors.New("the route decided this is a 403")
	err := writer.Do(ctx, func(ctx context.Context, s *Session) error {
		if err := s.SetUserRecoveryKey(ctx, "u-1", "UPK", "WRAP"); err != nil {
			return err
		}
		if err := s.ReplaceRecoveryShares(ctx, "u-1", []NewShare{
			{GuardianDeviceID: "d-1", Threshold: 2, TotalShares: 2, SealedShare: "s", Nonce: "n", SenderPublicKey: "k"},
		}); err != nil {
			return err
		}
		return sentinel
	})
	if !errors.Is(err, sentinel) {
		t.Fatalf("error is %v, want the callback's own", err)
	}

	repo := NewRepository(database.Reader)
	if _, err := repo.UserKey(ctx, "u-1"); !errors.Is(err, ErrNotFound) {
		t.Error("the recovery key survived a rolled-back transaction")
	}
	shares, err := repo.SharesByUser(ctx, "u-1")
	if err != nil {
		t.Fatalf("SharesByUser: %v", err)
	}
	if len(shares) != 0 {
		t.Errorf("%d shares survived a rolled-back transaction", len(shares))
	}
}

// --- the writes themselves -----------------------------------------------------------------

func TestSetUserRecoveryKeyProvisionsAnAccount(t *testing.T) {
	writer, database, dsn, ctx := newFixture(t, "wr_setkey")
	dbtest.SeedUser(t, dsn, "u-1", "Ada", "")
	repo := NewRepository(database.Reader)

	provisioned, err := inOneWrite(ctx, writer, func(ctx context.Context, s *Session) (bool, error) {
		return s.HasRecoveryKey(ctx, "u-1")
	})
	if err != nil {
		t.Fatalf("HasRecoveryKey: %v", err)
	}
	if provisioned {
		t.Fatal("a fresh account reports as provisioned")
	}

	if err := writer.Do(ctx, func(ctx context.Context, s *Session) error {
		return s.SetUserRecoveryKey(ctx, "u-1", "UPK", "WRAP")
	}); err != nil {
		t.Fatalf("SetUserRecoveryKey: %v", err)
	}

	key, err := repo.UserKey(ctx, "u-1")
	if err != nil {
		t.Fatalf("UserKey: %v", err)
	}
	if key.RecoveryPublicKey != "UPK" || key.RecoveryCodeWrap != "WRAP" {
		t.Errorf("key is %+v, want UPK/WRAP", key)
	}

	provisioned, err = inOneWrite(ctx, writer, func(ctx context.Context, s *Session) (bool, error) {
		return s.HasRecoveryKey(ctx, "u-1")
	})
	if err != nil {
		t.Fatalf("HasRecoveryKey: %v", err)
	}
	if !provisioned {
		t.Error("a provisioned account does not report as provisioned; this is the 409 on " +
			"POST /auth/recovery/provision, so the two halves must agree")
	}
}

// The relay treats a row with only one of the two blobs as un-provisioned (see UserKey), and
// the write path's 409 check has to read it the same way -- otherwise an account half written
// by some earlier bug could never be provisioned through one service and always through the
// other.
func TestHasRecoveryKeyMatchesTheReadPathOnAHalfProvisionedRow(t *testing.T) {
	writer, _, dsn, ctx := newFixture(t, "wr_halfkey")
	dbtest.SeedUser(t, dsn, "u-1", "Ada", "")
	dbtest.SetUserRecoveryKey(t, dsn, "u-1", "UPK", "") // public key only

	provisioned, err := inOneWrite(ctx, writer, func(ctx context.Context, s *Session) (bool, error) {
		return s.HasRecoveryKey(ctx, "u-1")
	})
	if err != nil {
		t.Fatalf("HasRecoveryKey: %v", err)
	}
	if provisioned {
		t.Error("a half-provisioned row reports as provisioned on the write path but not on the read path")
	}
}

// The assertion this route exists for: rotating a code replaces `recoveryCodeWrap` and leaves
// `recoveryPublicKey` **byte-identical**.
//
// Not a nicety. Every archive epoch key is sealed to that public half, as is every other device's
// wrap and every guardian share, so a statement that wrote a new public key beside the new wrap
// would orphan all of it -- silently, and with no way back. The wrap is checked too, since a
// no-op that changed nothing would otherwise satisfy the public-key half.
func TestReplaceUserRecoveryCodeWrapLeavesThePublicKeyByteIdentical(t *testing.T) {
	writer, database, dsn, ctx := newFixture(t, "wr_recodewrap")
	dbtest.SeedUser(t, dsn, "u-1", "Ada", "")
	dbtest.SetUserRecoveryKey(t, dsn, "u-1", "UPK", `{"salt":"old","nonce":"old","ciphertext":"old"}`)
	repo := NewRepository(database.Reader)

	const rotated = `{"salt":"new","nonce":"new","ciphertext":"new"}`
	if err := writer.Do(ctx, func(ctx context.Context, s *Session) error {
		return s.ReplaceUserRecoveryCodeWrap(ctx, "u-1", rotated)
	}); err != nil {
		t.Fatalf("ReplaceUserRecoveryCodeWrap: %v", err)
	}

	key, err := repo.UserKey(ctx, "u-1")
	if err != nil {
		t.Fatalf("UserKey: %v", err)
	}
	if key.RecoveryCodeWrap != rotated {
		t.Errorf("recoveryCodeWrap is %q, want the rotated wrap", key.RecoveryCodeWrap)
	}
	if key.RecoveryPublicKey != "UPK" {
		t.Fatalf("recoveryPublicKey is %q, want UPK unchanged. Rotating a code must not touch the "+
			"key: every ArchiveKeyWrap, every other device's UserRecoveryWrap and every guardian "+
			"share is sealed to this value, so changing it here orphans all of them.",
			key.RecoveryPublicKey)
	}
}

// A user with nothing to re-wrap is ErrNotFound, which the route answers as 404 -- and nothing is
// written, so a half-provisioned row does not become provisioned by a rotation.
//
// Both rows below are un-provisioned by userKeyProvisioned's definition, which is the same
// expression `GET /auth/recovery/code-wrap` 404s on. Reusing it is what keeps the PUT and the GET
// on one path from disagreeing about which accounts have a recovery key.
func TestReplaceUserRecoveryCodeWrapIsNotFoundWithoutAProvisionedKey(t *testing.T) {
	writer, database, dsn, ctx := newFixture(t, "wr_recodewrap_404")
	dbtest.SeedUser(t, dsn, "u-bare", "Bare", "")
	dbtest.SeedUser(t, dsn, "u-half", "Half", "")
	dbtest.SetUserRecoveryKey(t, dsn, "u-half", "UPK-half", "") // a public key, a NULL wrap

	for _, userID := range []string{"u-bare", "u-half", "no-such-user"} {
		err := writer.Do(ctx, func(ctx context.Context, s *Session) error {
			return s.ReplaceUserRecoveryCodeWrap(ctx, userID, "WRAP-new")
		})
		if !errors.Is(err, ErrNotFound) {
			t.Errorf("%s: error is %v, want ErrNotFound: the route answers 404 from this", userID, err)
		}
	}

	// The half-provisioned row is untouched: still a public key, still no wrap. A guard written as
	// a bare `WHERE "id" = $1` would have made this one provisioned -- under a code its owner's
	// device sealed against a secret nothing else was ever wrapped to.
	var publicKey, codeWrap sql.NullString
	if err := database.Reader.QueryRowContext(ctx,
		`SELECT "recoveryPublicKey", "recoveryCodeWrap" FROM public."User" WHERE "id" = $1`,
		"u-half").Scan(&publicKey, &codeWrap); err != nil {
		t.Fatalf("reading the half-provisioned row back: %v", err)
	}
	if publicKey.String != "UPK-half" {
		t.Errorf("recoveryPublicKey is %+v, want UPK-half", publicKey)
	}
	if codeWrap.Valid {
		t.Errorf("recoveryCodeWrap is %+v, want NULL: a refused rotation wrote a wrap anyway", codeWrap)
	}
}

// One user's rotation is one user's. A `WHERE` clause that lost its `"id" = $1` would re-wrap every
// provisioned account in the table to the caller's code.
func TestReplaceUserRecoveryCodeWrapTouchesOnlyThatUser(t *testing.T) {
	writer, database, dsn, ctx := newFixture(t, "wr_recodewrap_scope")
	dbtest.SeedUser(t, dsn, "u-1", "Ada", "")
	dbtest.SeedUser(t, dsn, "u-2", "Grace", "")
	dbtest.SetUserRecoveryKey(t, dsn, "u-1", "UPK-1", "WRAP-1")
	dbtest.SetUserRecoveryKey(t, dsn, "u-2", "UPK-2", "WRAP-2")
	repo := NewRepository(database.Reader)

	if err := writer.Do(ctx, func(ctx context.Context, s *Session) error {
		return s.ReplaceUserRecoveryCodeWrap(ctx, "u-1", "WRAP-1-rotated")
	}); err != nil {
		t.Fatalf("ReplaceUserRecoveryCodeWrap: %v", err)
	}

	other, err := repo.UserKey(ctx, "u-2")
	if err != nil {
		t.Fatalf("UserKey: %v", err)
	}
	if other.RecoveryCodeWrap != "WRAP-2" || other.RecoveryPublicKey != "UPK-2" {
		t.Errorf("the other user's key is %+v, want UPK-2/WRAP-2: the rotation was not scoped", other)
	}
}

func TestUpsertUserRecoveryWrapReplacesAnExistingWrap(t *testing.T) {
	writer, database, dsn, ctx := newFixture(t, "wr_upsertwrap")
	dbtest.SeedUser(t, dsn, "u-1", "Ada", "")
	repo := NewRepository(database.Reader)

	if err := writer.Do(ctx, func(ctx context.Context, s *Session) error {
		return s.UpsertUserRecoveryWrap(ctx, "u-1", "d-1", "b1", "n1", "k1")
	}); err != nil {
		t.Fatalf("first upsert: %v", err)
	}
	first, err := repo.WrapForDevice(ctx, "u-1", "d-1")
	if err != nil {
		t.Fatalf("WrapForDevice: %v", err)
	}

	if err := writer.Do(ctx, func(ctx context.Context, s *Session) error {
		return s.UpsertUserRecoveryWrap(ctx, "u-1", "d-1", "b2", "n2", "k2")
	}); err != nil {
		t.Fatalf("second upsert: %v", err)
	}
	second, err := repo.WrapForDevice(ctx, "u-1", "d-1")
	if err != nil {
		t.Fatalf("WrapForDevice: %v", err)
	}
	if second.Boxed != "b2" || second.Nonce != "n2" || second.SenderPublicKey != "k2" {
		t.Errorf("the wrap was not replaced: %+v", second)
	}
	// Prisma's `update:` clause leaves createdAt alone, and so does this: it records when the
	// device was first wrapped, and a re-wrap after a rotation should not make it look new.
	if !second.CreatedAt.Equal(first.CreatedAt) {
		t.Errorf("createdAt moved from %s to %s on an upsert", first.CreatedAt, second.CreatedAt)
	}
}

// Mirrors the relay's "re-provisioning replaces previous shares", including the ordering its
// assertion depends on: `listRecoveryShares` returns the quorum in provisioning order, and here
// that order survives only because every share of one transaction ties on `createdAt` and the
// minted ids sort in insertion order.
func TestReplaceRecoverySharesReplacesTheWholeQuorumInOrder(t *testing.T) {
	writer, database, dsn, ctx := newFixture(t, "wr_replaceshares")
	dbtest.SeedUser(t, dsn, "u-1", "Ada", "")
	repo := NewRepository(database.Reader)

	if err := writer.Do(ctx, func(ctx context.Context, s *Session) error {
		return s.ReplaceRecoveryShares(ctx, "u-1", quorum("old-1", "old-2"))
	}); err != nil {
		t.Fatalf("first provisioning: %v", err)
	}
	if err := writer.Do(ctx, func(ctx context.Context, s *Session) error {
		return s.ReplaceRecoveryShares(ctx, "u-1", quorum("new-1", "new-2", "new-3"))
	}); err != nil {
		t.Fatalf("re-provisioning: %v", err)
	}

	shares, err := repo.SharesByUser(ctx, "u-1")
	if err != nil {
		t.Fatalf("SharesByUser: %v", err)
	}
	got := make([]string, 0, len(shares))
	for _, share := range shares {
		got = append(got, share.GuardianDeviceID)
	}
	want := []string{"new-1", "new-2", "new-3"}
	if len(got) != len(want) {
		t.Fatalf("shares are %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("shares are %v, want %v (in provisioning order: the relay's own test "+
				"asserts this list positionally)", got, want)
		}
	}
}

// `DELETE /auth/recovery/shares` is `replaceRecoveryShares(userId, [])`, and it must not touch
// anybody else's quorum.
func TestReplaceRecoverySharesWithNoneDeletesOnlyTheCallers(t *testing.T) {
	writer, database, dsn, ctx := newFixture(t, "wr_deleteshares")
	dbtest.SeedUser(t, dsn, "u-1", "Ada", "")
	dbtest.SeedUser(t, dsn, "u-2", "Grace", "")
	repo := NewRepository(database.Reader)

	if err := writer.Do(ctx, func(ctx context.Context, s *Session) error {
		if err := s.ReplaceRecoveryShares(ctx, "u-1", quorum("d-1", "d-2")); err != nil {
			return err
		}
		return s.ReplaceRecoveryShares(ctx, "u-2", quorum("d-3", "d-4"))
	}); err != nil {
		t.Fatalf("provisioning: %v", err)
	}

	if err := writer.Do(ctx, func(ctx context.Context, s *Session) error {
		return s.ReplaceRecoveryShares(ctx, "u-1", nil)
	}); err != nil {
		t.Fatalf("delete: %v", err)
	}

	mine, err := repo.SharesByUser(ctx, "u-1")
	if err != nil {
		t.Fatalf("SharesByUser: %v", err)
	}
	if len(mine) != 0 {
		t.Errorf("%d of the caller's shares survived the delete", len(mine))
	}
	theirs, err := repo.SharesByUser(ctx, "u-2")
	if err != nil {
		t.Fatalf("SharesByUser: %v", err)
	}
	if len(theirs) != 2 {
		t.Errorf("%d shares left for the other user, want 2: the delete was not scoped", len(theirs))
	}
}

func TestProvisionOrgRecoveryIs404ForAnAbsentWorkspace(t *testing.T) {
	writer, _, _, ctx := newFixture(t, "wr_org404")

	found, err := inOneWrite(ctx, writer, func(ctx context.Context, s *Session) (bool, error) {
		return s.ProvisionOrgRecovery(ctx, "no-such-workspace", "OPK", orgQuorum("a-1", "a-2"))
	})
	if err != nil {
		t.Fatalf("ProvisionOrgRecovery: %v", err)
	}
	if found {
		t.Error("provisioning a workspace that does not exist reported success; the relay 404s")
	}
}

// The behaviour the archive design depends on: re-provisioning replaces **this generation's**
// shares and leaves superseded generations standing, because archives stay wrapped to whichever
// org key was current when they were written.
func TestReProvisioningOrgRecoveryKeepsSupersededGenerations(t *testing.T) {
	writer, database, dsn, ctx := newFixture(t, "wr_orggenerations")
	dbtest.SeedWorkspace(t, dsn, "w-1", "Core")
	repo := NewRepository(database.Reader)

	for _, key := range []string{"OPK-1", "OPK-2"} {
		found, err := inOneWrite(ctx, writer, func(ctx context.Context, s *Session) (bool, error) {
			return s.ProvisionOrgRecovery(ctx, "w-1", key, orgQuorum("a-1", "a-2"))
		})
		if err != nil {
			t.Fatalf("provisioning %s: %v", key, err)
		}
		if !found {
			t.Fatalf("provisioning %s reported no such workspace", key)
		}
	}

	shares, err := repo.OrgSharesByWorkspace(ctx, "w-1")
	if err != nil {
		t.Fatalf("OrgSharesByWorkspace: %v", err)
	}
	generations := map[string]int{}
	for _, share := range shares {
		generations[share.OrgRecoveryPublicKey.String]++
	}
	if generations["OPK-1"] != 2 {
		t.Errorf("%d shares left for the superseded generation, want 2: the archives wrapped to "+
			"OPK-1 are now unrecoverable", generations["OPK-1"])
	}
	if generations["OPK-2"] != 2 {
		t.Errorf("%d shares for the current generation, want 2", generations["OPK-2"])
	}

	// Re-provisioning the *same* generation replaces it rather than accumulating.
	if _, err := inOneWrite(ctx, writer, func(ctx context.Context, s *Session) (bool, error) {
		return s.ProvisionOrgRecovery(ctx, "w-1", "OPK-2", orgQuorum("a-3", "a-4", "a-5"))
	}); err != nil {
		t.Fatalf("re-provisioning OPK-2: %v", err)
	}
	shares, err = repo.OrgSharesByWorkspace(ctx, "w-1")
	if err != nil {
		t.Fatalf("OrgSharesByWorkspace: %v", err)
	}
	if len(shares) != 5 {
		t.Errorf("%d org shares, want 5 (2 superseded + 3 current)", len(shares))
	}
}

// Clearing takes every generation, unlike provisioning. That asymmetry is the relay's.
func TestClearOrgRecoveryRemovesEveryGeneration(t *testing.T) {
	writer, database, dsn, ctx := newFixture(t, "wr_orgclear")
	dbtest.SeedWorkspace(t, dsn, "w-1", "Core")
	dbtest.SeedWorkspace(t, dsn, "w-2", "Other")
	// A row predating key generations: NULL orgRecoveryPublicKey. It survives provisioning (SQL
	// equality never matches NULL) and must not survive clearing.
	dbtest.SeedOrgRecoveryShare(t, dsn, "os-legacy", "w-1", "", "a-0", 2, 2, "s", "n", "k", at(0))
	repo := NewRepository(database.Reader)

	for _, key := range []string{"OPK-1", "OPK-2"} {
		if _, err := inOneWrite(ctx, writer, func(ctx context.Context, s *Session) (bool, error) {
			return s.ProvisionOrgRecovery(ctx, "w-1", key, orgQuorum("a-1", "a-2"))
		}); err != nil {
			t.Fatalf("provisioning %s: %v", key, err)
		}
	}
	if _, err := inOneWrite(ctx, writer, func(ctx context.Context, s *Session) (bool, error) {
		return s.ProvisionOrgRecovery(ctx, "w-2", "OPK-X", orgQuorum("b-1", "b-2"))
	}); err != nil {
		t.Fatalf("provisioning the other workspace: %v", err)
	}

	found, err := inOneWrite(ctx, writer, func(ctx context.Context, s *Session) (bool, error) {
		return s.ClearOrgRecovery(ctx, "w-1")
	})
	if err != nil {
		t.Fatalf("ClearOrgRecovery: %v", err)
	}
	if !found {
		t.Fatal("clearing an existing workspace reported no such workspace")
	}

	shares, err := repo.OrgSharesByWorkspace(ctx, "w-1")
	if err != nil {
		t.Fatalf("OrgSharesByWorkspace: %v", err)
	}
	if len(shares) != 0 {
		t.Errorf("%d org shares survived the clear (including the NULL-generation row?)", len(shares))
	}
	other, err := repo.OrgSharesByWorkspace(ctx, "w-2")
	if err != nil {
		t.Fatalf("OrgSharesByWorkspace: %v", err)
	}
	if len(other) != 2 {
		t.Errorf("%d shares left in the other workspace, want 2: the clear was not scoped", len(other))
	}

	var mode string
	var key sql.NullString
	if err := database.Reader.QueryRowContext(ctx,
		`SELECT "recoveryMode", "orgRecoveryPublicKey" FROM public."Workspace" WHERE "id" = $1`,
		"w-1").Scan(&mode, &key); err != nil {
		t.Fatalf("reading the workspace back: %v", err)
	}
	if mode != "none" || key.Valid {
		t.Errorf("workspace is recoveryMode=%q orgRecoveryPublicKey=%+v, want none/NULL", mode, key)
	}
}

func TestClearOrgRecoveryIs404ForAnAbsentWorkspace(t *testing.T) {
	writer, _, _, ctx := newFixture(t, "wr_orgclear404")

	found, err := inOneWrite(ctx, writer, func(ctx context.Context, s *Session) (bool, error) {
		return s.ClearOrgRecovery(ctx, "no-such-workspace")
	})
	if err != nil {
		t.Fatalf("ClearOrgRecovery: %v", err)
	}
	if found {
		t.Error("clearing a workspace that does not exist reported success; the relay 404s")
	}
}

func TestWorkspaceRoleOnTheWriteTransactionMatchesTheReadPath(t *testing.T) {
	writer, database, dsn, ctx := newFixture(t, "wr_role")
	dbtest.SeedUser(t, dsn, "u-1", "Ada", "")
	dbtest.SeedUser(t, dsn, "u-2", "Grace", "")
	dbtest.SeedWorkspace(t, dsn, "w-1", "Core")
	dbtest.SeedWorkspaceMember(t, dsn, "w-1", "u-1", "admin")
	repo := NewRepository(database.Reader)

	role, err := inOneWrite(ctx, writer, func(ctx context.Context, s *Session) (Role, error) {
		return s.WorkspaceRole(ctx, "w-1", "u-1")
	})
	if err != nil {
		t.Fatalf("WorkspaceRole: %v", err)
	}
	readRole, err := repo.WorkspaceRole(ctx, "w-1", "u-1")
	if err != nil {
		t.Fatalf("Repository.WorkspaceRole: %v", err)
	}
	if role != readRole || role != RoleAdmin {
		t.Errorf("write path reads %q, read path reads %q, want %q", role, readRole, RoleAdmin)
	}

	_, err = inOneWrite(ctx, writer, func(ctx context.Context, s *Session) (Role, error) {
		return s.WorkspaceRole(ctx, "w-1", "u-2")
	})
	if !errors.Is(err, ErrNotFound) {
		t.Errorf("a non-member produced %v, want ErrNotFound", err)
	}
}

// The write half of issue #97: "own devices" excludes revoked ones, everywhere.
func TestOwnDeviceIDsExcludesRevokedDevices(t *testing.T) {
	writer, _, dsn, ctx := newFixture(t, "wr_devices")
	dbtest.SeedUser(t, dsn, "u-1", "Ada", "")
	dbtest.SeedUser(t, dsn, "u-2", "Grace", "")
	dbtest.SeedDevice(t, dsn, "d-live", "u-1", "pk-1", "desktop", "D1", false)
	dbtest.SeedDevice(t, dsn, "d-revoked", "u-1", "pk-2", "cli", "D2", true)
	dbtest.SeedDevice(t, dsn, "d-other", "u-2", "pk-3", "cli", "D3", false)

	ids, err := inOneWrite(ctx, writer, func(ctx context.Context, s *Session) (map[string]bool, error) {
		return s.OwnDeviceIDs(ctx, "u-1")
	})
	if err != nil {
		t.Fatalf("OwnDeviceIDs: %v", err)
	}
	// Revoked excluded (#97): a wrap sealed to a revoked device is one `/auth/recovery/status`
	// will never report as missing and no live device can ever open, so storing it produces a
	// state a client cannot reconcile.
	if !ids["d-live"] {
		t.Errorf("device set is %v, want the caller's live device", ids)
	}
	if ids["d-revoked"] {
		t.Errorf("device set is %v, want the revoked device excluded (#97)", ids)
	}
	if ids["d-other"] {
		t.Error("another user's device is in the caller's device set")
	}
}

// The fence for the write half of the opaque-payload rule: what a client sends is what is
// stored, byte for byte, with no normalisation and no format check.
func TestWrittenPayloadsAreStoredByteForByte(t *testing.T) {
	writer, database, dsn, ctx := newFixture(t, "wr_opaque")
	dbtest.SeedUser(t, dsn, "u-1", "Ada", "")
	dbtest.SeedWorkspace(t, dsn, "w-1", "Core")
	repo := NewRepository(database.Reader)

	// Deliberately not base64, not JSON, and carrying whitespace, unicode and a NUL-adjacent
	// escape: the relay accepts any non-empty string and so must this.
	const awkward = "  {\"salt\":\"AA==\"} \t not base64 -- ünïcødé \\x00 padding== "

	if err := writer.Do(ctx, func(ctx context.Context, s *Session) error {
		if err := s.SetUserRecoveryKey(ctx, "u-1", awkward+"pk", awkward+"wrap"); err != nil {
			return err
		}
		if err := s.UpsertUserRecoveryWrap(ctx, "u-1", "d-1", awkward+"b", awkward+"n", awkward+"k"); err != nil {
			return err
		}
		if err := s.ReplaceRecoveryShares(ctx, "u-1", []NewShare{{
			GuardianDeviceID: "d-1", Threshold: 2, TotalShares: 2,
			SealedShare: awkward + "s", Nonce: awkward + "n", SenderPublicKey: awkward + "k",
		}}); err != nil {
			return err
		}
		_, err := s.ProvisionOrgRecovery(ctx, "w-1", awkward+"org", []NewOrgShare{{
			AdminDeviceID: "a-1", Threshold: 2, TotalShares: 2,
			SealedShare: awkward + "s", Nonce: awkward + "n", SenderPublicKey: awkward + "k",
		}})
		return err
	}); err != nil {
		t.Fatalf("writing awkward payloads: %v", err)
	}

	key, err := repo.UserKey(ctx, "u-1")
	if err != nil {
		t.Fatalf("UserKey: %v", err)
	}
	if key.RecoveryPublicKey != awkward+"pk" || key.RecoveryCodeWrap != awkward+"wrap" {
		t.Error("the recovery key blobs did not round-trip unchanged")
	}
	wrap, err := repo.WrapForDevice(ctx, "u-1", "d-1")
	if err != nil {
		t.Fatalf("WrapForDevice: %v", err)
	}
	if wrap.Boxed != awkward+"b" || wrap.Nonce != awkward+"n" || wrap.SenderPublicKey != awkward+"k" {
		t.Error("the device wrap blobs did not round-trip unchanged")
	}
	shares, err := repo.SharesByUser(ctx, "u-1")
	if err != nil {
		t.Fatalf("SharesByUser: %v", err)
	}
	if len(shares) != 1 || shares[0].SealedShare != awkward+"s" {
		t.Error("the sealed share did not round-trip unchanged")
	}
	orgShares, err := repo.OrgSharesByWorkspace(ctx, "w-1")
	if err != nil {
		t.Fatalf("OrgSharesByWorkspace: %v", err)
	}
	if len(orgShares) != 1 || orgShares[0].OrgRecoveryPublicKey.String != awkward+"org" {
		t.Error("the org recovery public key did not round-trip unchanged")
	}
}

// --- structural guards ---------------------------------------------------------------------

// One request, one transaction, structurally: Do is the only exported method, so the only way to
// reach a Session is through a call that opened a transaction for it.
//
// Reflection rather than a reading of the file, so a convenience method added later -- a
// `BeginTx`, a `Pool()`, an `ExecOutsideTheTransaction` -- fails a test rather than a review.
func TestWriterExposesNoWayToWriteOutsideATransaction(t *testing.T) {
	writerType := reflect.TypeOf(&Writer{})

	allowed := map[string]bool{"Do": true}
	for i := range writerType.NumMethod() {
		name := writerType.Method(i).Name
		if !allowed[name] {
			t.Errorf("Writer has an undeclared exported method %q. The only way to write these "+
				"tables must be Writer.Do, because Do is what opens the transaction every write "+
				"and every rule-read shares. A second entry point is a second place that "+
				"sharing can be lost.", name)
		}
	}

	// Neither type may hand out a handle that could be used outside that transaction.
	for _, typ := range []reflect.Type{reflect.TypeOf(&Writer{}), reflect.TypeOf(&Session{})} {
		for i := range typ.NumMethod() {
			method := typ.Method(i)
			for out := range method.Type.NumOut() {
				switch method.Type.Out(out).String() {
				case "*sql.DB", "*sql.Tx", "*sql.Conn":
					t.Errorf("%s.%s hands out %s, so a caller can write outside the request's transaction",
						typ, method.Name, method.Type.Out(out))
				}
			}
		}
	}
}

func TestNewWriterRejectsAnUnusableConfiguration(t *testing.T) {
	for _, tc := range []struct {
		name string
		call func()
	}{
		{"a nil pool", func() { NewWriter(nil) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			defer func() {
				if recover() == nil {
					t.Error("NewWriter accepted it; the failure would surface on the first write")
				}
			}()
			tc.call()
		})
	}
}

// --- helpers ---------------------------------------------------------------------------------

// inOneWrite runs a Session function that returns a value, inside one write transaction.
// Committed, so the callers above that write are testing the committed state.
func inOneWrite[T any](ctx context.Context, writer *Writer, fn func(context.Context, *Session) (T, error)) (T, error) {
	var result T
	err := writer.Do(ctx, func(ctx context.Context, s *Session) error {
		var err error
		result, err = fn(ctx, s)
		return err
	})
	return result, err
}

// quorum is n guardian shares with a threshold of 2, distinguishable by device id.
func quorum(deviceIDs ...string) []NewShare {
	shares := make([]NewShare, 0, len(deviceIDs))
	for _, id := range deviceIDs {
		shares = append(shares, NewShare{
			GuardianDeviceID: id, Threshold: 2, TotalShares: len(deviceIDs),
			SealedShare: "sealed-" + id, Nonce: "nonce-" + id, SenderPublicKey: "spk-" + id,
		})
	}
	return shares
}

func orgQuorum(deviceIDs ...string) []NewOrgShare {
	shares := make([]NewOrgShare, 0, len(deviceIDs))
	for _, id := range deviceIDs {
		shares = append(shares, NewOrgShare{
			AdminDeviceID: id, Threshold: 2, TotalShares: len(deviceIDs),
			SealedShare: "sealed-" + id, Nonce: "nonce-" + id, SenderPublicKey: "spk-" + id,
		})
	}
	return shares
}

// Two provisions of one account must not both succeed.
//
// The generation row's lock is a *share* lock and deliberately does not serialise two
// `cadre-api` writers against each other, so nothing in Writer.Do stops both from reading "not
// provisioned". Session.HasRecoveryKey's `FOR UPDATE` on the user row is what does, and this
// test is the fence: drop the `FOR UPDATE` and the second reader returns immediately with
// `false`, which is the state where two provisions both answer 200 and the first one's device
// wraps are sealed to a key that was overwritten.
//
// Deterministic rather than racy: the second transaction is required to *block* while the first
// holds the row, which is the property, and a check-then-act implementation fails that
// assertion rather than failing it one run in twenty.
func TestTwoConcurrentProvisionsCannotBothSeeAnUnprovisionedAccount(t *testing.T) {
	writer, _, dsn, ctx := newFixture(t, "wr_provision_race")
	dbtest.SeedUser(t, dsn, "u-1", "Ada", "")

	type reading struct {
		provisioned bool
		err         error
	}
	second := make(chan reading, 1)

	err := writer.Do(ctx, func(ctx context.Context, s *Session) error {
		provisioned, err := s.HasRecoveryKey(ctx, "u-1")
		if err != nil {
			return err
		}
		if provisioned {
			t.Error("a fresh account reports as provisioned")
		}
		if err := s.SetUserRecoveryKey(ctx, "u-1", "UPK-first", "WRAP-first"); err != nil {
			return err
		}

		// A second provisioning of the same account, concurrently.
		go func() {
			var got reading
			got.err = writer.Do(context.Background(), func(ctx context.Context, s *Session) error {
				var err error
				got.provisioned, err = s.HasRecoveryKey(ctx, "u-1")
				return err
			})
			second <- got
		}()

		const graceForAnUnblockedRead = 750 * time.Millisecond
		select {
		case got := <-second:
			t.Errorf("the second provisioning read the account (provisioned=%v, err=%v) while the "+
				"first was still open. Both would pass the 409 check and both would write, and "+
				"the first request's device wraps would be sealed to an overwritten key. "+
				"Session.HasRecoveryKey must lock the user row with FOR UPDATE.",
				got.provisioned, got.err)
		case <-time.After(graceForAnUnblockedRead):
			// Still blocked, which is the property under test.
		}
		return nil
	})
	if err != nil {
		t.Fatalf("the first provisioning failed: %v", err)
	}

	select {
	case got := <-second:
		if got.err != nil {
			t.Fatalf("the second provisioning failed once unblocked: %v", got.err)
		}
		if !got.provisioned {
			t.Error("the second provisioning still sees an unprovisioned account after the first " +
				"committed, so it would overwrite the key instead of answering 409")
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the second provisioning never completed; the row lock was not released")
	}
}
