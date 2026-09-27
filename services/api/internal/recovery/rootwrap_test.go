package recovery

import (
	"context"
	"errors"
	"testing"

	"github.com/AlayaGear/gear-cadre/services/api/internal/db"
	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

/*
Root wraps: several independent wraps of one unchanged root key.

The property every test here circles is that a wrap is *the only server-side copy of the root*.
Nothing below is about convenience. Losing the last wrap loses every archive the account owns,
silently, months later -- so the interesting assertions are the refusals and the things that stay
byte-identical rather than the happy paths.

# Mutation log

Each guard was removed from `recovery.go` or `writer.go`, `go test ./internal/recovery` was run,
and the named test was seen **failing**; the mutation was then reverted.

| mutation | test that went red |
|---|---|
| the `codeAt < 0` read-through dropped | `TestRootWrapsReadsTheLegacyColumnWhenTheTableHasNoCodeRow` |
| the differing-wrap branch dropped (table wins again) | `TestRootWrapsPrefersTheLegacyColumnWhenTheyDiffer` |
| the read-through appended unconditionally | `TestRootWrapsReturnsOneWrapWhenTheTableAndColumnAgree` |
| `SecureTier` returning `len(wraps) == 0` | `TestSecureTierIsFalseExactlyWhenAPasswordWrapExists` |
| the paired `UPDATE "User"` dropped from `UpsertRootWrap` | `TestUpsertRootWrapPairsACodeWrapToTheLegacyColumn` |
| the paired upsert dropped from `ReplaceUserRecoveryCodeWrap` | `TestReplacingTheCodeWrapReachesTheRootWrapTable` |
| the `total <= 1` check dropped from `DeleteRootWrap` | `TestDeleteRootWrapRefusesTheLastWrap` |
| the `kind != RootWrapPassword` refusal dropped | `TestDeleteRootWrapRefusesACodeWrapEvenWhenAnotherRemains` |
| `HasRecoveryKey` gate dropped from `UpsertRootWrap` | `TestUpsertRootWrapRefusesAnUnprovisionedAccount` |
*/

// newRepositoryOver opens a read-only Repository over an already-built fixture database, for the
// tests that write through a Session and then have to read back the way a route would.
func newRepositoryOver(t *testing.T, dsn string) *Repository {
	t.Helper()
	database, err := db.Open(testContext(t), db.Config{URL: dsn, Schema: writerTestSchema})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = database.Close() })
	return NewRepository(database.Reader)
}

// provisionedUser seeds a user with a root (a `recoveryPublicKey`) and a legacy code wrap, which
// is what every account looked like before migration 00013.
func provisionedUser(t *testing.T, dsn, userID string) {
	t.Helper()
	dbtest.SeedUser(t, dsn, userID, userID, "")
	dbtest.SetUserRecoveryKey(t, dsn, userID, "UPK-"+userID, "LEGACY-WRAP")
}

// The read-through migration 00013's doc promises, and the reason it exists: a rolling deploy
// leaves the previous binary writing the column and knowing nothing about the table.
//
// Without this, such a user reads as having no code wrap, `/auth/recovery/status` reports them
// unprovisioned, and they are invited to re-provision recovery they already have -- which the
// once-only 409 then refuses. An account that cannot move in either direction.
func TestRootWrapsReadsTheLegacyColumnWhenTheTableHasNoCodeRow(t *testing.T) {
	repo, dsn, ctx := newRepository(t, "rootwrap_readthrough")
	provisionedUser(t, dsn, "u-1")

	wraps, err := repo.RootWraps(ctx, "u-1")
	if err != nil {
		t.Fatalf("RootWraps: %v", err)
	}
	if len(wraps) != 1 {
		t.Fatalf("%d wraps, want 1: %+v", len(wraps), wraps)
	}
	if wraps[0].Kind != RootWrapCode || wraps[0].Wrap != "LEGACY-WRAP" {
		t.Errorf("wrap %+v, want the legacy column's code wrap", wraps[0])
	}
}

/*
The tie-break, and it goes the way the obvious answer does not.

Two places can answer "what is this user's code wrap" for one release. Every writer in *this*
release pairs them, so after any write by this binary they are equal; the only way they can differ
is a write that touched one and not the other, and the only writer that does that is a **previous
release's binary**, which knows nothing about the table. So a difference is not ambiguous -- the
column is the newer value.

Preferring the table would break recovery-code rotation during a rolling deploy, which is how this
was found in review: an old instance serves `PUT /auth/recovery/code-wrap`, writes the column, and
a table-preferring reader keeps answering the pre-rotation wrap -- so the code the user has just
written down opens nothing, and the only symptom arrives the day they try it.

Exactly one wrap either way: appending both would leave a client opening the root with whichever
ordering Postgres happened to produce.
*/
func TestRootWrapsPrefersTheLegacyColumnWhenTheyDiffer(t *testing.T) {
	repo, dsn, ctx := newRepository(t, "rootwrap_tiebreak")
	provisionedUser(t, dsn, "u-1") // column = LEGACY-WRAP
	dbtest.SeedUserRootWrap(t, dsn, "u-1", "code", "STALE-TABLE-WRAP")

	wraps, err := repo.RootWraps(ctx, "u-1")
	if err != nil {
		t.Fatalf("RootWraps: %v", err)
	}
	if len(wraps) != 1 {
		t.Fatalf("%d wraps, want exactly 1 -- the two must be reconciled, not both returned: %+v",
			len(wraps), wraps)
	}
	if wraps[0].Wrap != "LEGACY-WRAP" {
		t.Errorf("wrap %q, want the column's: an old binary's rotation is the newer write", wraps[0].Wrap)
	}
}

// The ordinary case, where the pairing held: one wrap, and no duplicate from the read-through.
func TestRootWrapsReturnsOneWrapWhenTheTableAndColumnAgree(t *testing.T) {
	repo, dsn, ctx := newRepository(t, "rootwrap_agree")
	provisionedUser(t, dsn, "u-1")
	dbtest.SeedUserRootWrap(t, dsn, "u-1", "code", "LEGACY-WRAP")

	wraps, err := repo.RootWraps(ctx, "u-1")
	if err != nil {
		t.Fatalf("RootWraps: %v", err)
	}
	if len(wraps) != 1 || wraps[0].Wrap != "LEGACY-WRAP" {
		t.Errorf("wraps %+v, want exactly the one agreed wrap", wraps)
	}
}

// The tier is a claim about whether the password can reach the root, so it is false exactly when
// a password wrap exists -- not "when there are wraps", and not "when there is more than one".
//
// The vacuous case matters too: an account with no wraps is reported secure, because nothing can
// open a root it does not have. `provisioned` is the field that separates that from a real secure
// account, and a client has to read both.
func TestSecureTierIsFalseExactlyWhenAPasswordWrapExists(t *testing.T) {
	for _, testCase := range []struct {
		name  string
		kinds []RootWrapKind
		want  bool
	}{
		{"no wraps at all", nil, true},
		{"code only", []RootWrapKind{RootWrapCode}, true},
		{"password only", []RootWrapKind{RootWrapPassword}, false},
		{"both", []RootWrapKind{RootWrapCode, RootWrapPassword}, false},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			wraps := make([]RootWrap, 0, len(testCase.kinds))
			for _, kind := range testCase.kinds {
				wraps = append(wraps, RootWrap{Kind: kind, Wrap: "W"})
			}
			if got := SecureTier(wraps); got != testCase.want {
				t.Errorf("SecureTier(%v) = %v, want %v", testCase.kinds, got, testCase.want)
			}
		})
	}
}

// A code wrap is written to both places while the legacy column survives, so a rollback to the
// previous binary reads the current code rather than a stale one.
func TestUpsertRootWrapPairsACodeWrapToTheLegacyColumn(t *testing.T) {
	writer, database, dsn, ctx := newFixture(t, "rootwrap_pair")
	provisionedUser(t, dsn, "u-1")

	if _, err := inOneWrite(ctx, writer, func(ctx context.Context, s *Session) (bool, error) {
		return true, s.UpsertRootWrap(ctx, "u-1", RootWrapCode, "ROTATED", false)
	}); err != nil {
		t.Fatalf("UpsertRootWrap: %v", err)
	}

	var column string
	if err := database.Reader.QueryRowContext(ctx,
		`SELECT "recoveryCodeWrap" FROM public."User" WHERE "id" = $1`, "u-1").Scan(&column); err != nil {
		t.Fatalf("reading the legacy column: %v", err)
	}
	if column != "ROTATED" {
		t.Errorf("legacy column %q, want the new wrap: a rolled back binary would read the old code", column)
	}
}

// A password wrap has no column to pair with, and must not be smuggled into the code one --
// that would let a rolled back binary treat a password wrap as a recovery-code wrap and fail to
// open it, reporting "wrong recovery code" for a code that was never wrong.
func TestUpsertRootWrapLeavesTheLegacyColumnAloneForAPasswordWrap(t *testing.T) {
	writer, database, dsn, ctx := newFixture(t, "rootwrap_pw_nopair")
	provisionedUser(t, dsn, "u-1")

	if _, err := inOneWrite(ctx, writer, func(ctx context.Context, s *Session) (bool, error) {
		return true, s.UpsertRootWrap(ctx, "u-1", RootWrapPassword, "PW-WRAP", false)
	}); err != nil {
		t.Fatalf("UpsertRootWrap: %v", err)
	}

	var column string
	if err := database.Reader.QueryRowContext(ctx,
		`SELECT "recoveryCodeWrap" FROM public."User" WHERE "id" = $1`, "u-1").Scan(&column); err != nil {
		t.Fatalf("reading the legacy column: %v", err)
	}
	if column != "LEGACY-WRAP" {
		t.Errorf("legacy column %q, want it untouched", column)
	}
}

// **The invariant the whole design rests on.** Adding or replacing a wrap changes how the root is
// reached, never the root, so `recoveryPublicKey` stays byte-identical and every ArchiveKeyWrap
// sealed to it stays valid. A route that wrote a new public key beside a new wrap would orphan
// every archive the account owns.
func TestUpsertRootWrapNeverTouchesTheRecoveryPublicKey(t *testing.T) {
	writer, database, dsn, ctx := newFixture(t, "rootwrap_upk_stable")
	provisionedUser(t, dsn, "u-1")

	for _, kind := range []RootWrapKind{RootWrapPassword, RootWrapCode} {
		if _, err := inOneWrite(ctx, writer, func(ctx context.Context, s *Session) (bool, error) {
			return true, s.UpsertRootWrap(ctx, "u-1", kind, "W-"+string(kind), false)
		}); err != nil {
			t.Fatalf("UpsertRootWrap(%s): %v", kind, err)
		}
	}

	var publicKey string
	if err := database.Reader.QueryRowContext(ctx,
		`SELECT "recoveryPublicKey" FROM public."User" WHERE "id" = $1`, "u-1").Scan(&publicKey); err != nil {
		t.Fatalf("reading the recovery public key: %v", err)
	}
	if publicKey != "UPK-u-1" {
		t.Errorf("recoveryPublicKey %q, want it unchanged: every ArchiveKeyWrap is sealed to it", publicKey)
	}
}

// Without a root there is nothing for a wrap to be a wrap *of*, and storing one would leave key
// material sealed to a public key no row names.
func TestUpsertRootWrapRefusesAnUnprovisionedAccount(t *testing.T) {
	writer, _, dsn, ctx := newFixture(t, "rootwrap_unprovisioned")
	dbtest.SeedUser(t, dsn, "u-1", "One", "")

	_, err := inOneWrite(ctx, writer, func(ctx context.Context, s *Session) (bool, error) {
		return true, s.UpsertRootWrap(ctx, "u-1", RootWrapPassword, "PW", false)
	})
	if !errors.Is(err, ErrNotFound) {
		t.Errorf("err %v, want ErrNotFound", err)
	}
}

// **The data-loss guard.** The last wrap is the last copy of the root, so removing it destroys
// every archive the account owns -- and nothing fails until someone tries to read one.
func TestDeleteRootWrapRefusesTheLastWrap(t *testing.T) {
	writer, database, dsn, ctx := newFixture(t, "rootwrap_last")
	provisionedUser(t, dsn, "u-1")
	dbtest.SeedUserRootWrap(t, dsn, "u-1", "password", "ONLY-WRAP")

	_, err := inOneWrite(ctx, writer, func(ctx context.Context, s *Session) (bool, error) {
		return true, s.DeleteRootWrap(ctx, "u-1", RootWrapPassword)
	})
	if !errors.Is(err, ErrLastRootWrap) {
		t.Fatalf("err %v, want ErrLastRootWrap", err)
	}

	var remaining int
	if err := database.Reader.QueryRowContext(ctx,
		`SELECT count(*) FROM public."UserRootWrap" WHERE "userId" = $1`, "u-1").Scan(&remaining); err != nil {
		t.Fatalf("counting wraps: %v", err)
	}
	if remaining != 1 {
		t.Errorf("%d wraps left, want the refused one still there", remaining)
	}
}

/*
A `code` wrap cannot be deleted at all, which closes a data-loss path found in review.

While it was deletable, an account could add a password wrap, delete its code wrap -- permitted,
since one wrap remained -- and then a `goose down`, or a rollback to a binary that reads only the
legacy column, would leave it with no reachable root. The migration's own note claimed such an
account "falls back to its recovery code", false for exactly the accounts that had done this.

No caller wants it: adopting secure tier deletes the *password* wrap, adopting normal tier adds one.
*/
func TestDeleteRootWrapRefusesACodeWrapEvenWhenAnotherRemains(t *testing.T) {
	writer, database, dsn, ctx := newFixture(t, "rootwrap_code_undeletable")
	provisionedUser(t, dsn, "u-1")
	dbtest.SeedUserRootWrap(t, dsn, "u-1", "code", "CODE-WRAP")
	dbtest.SeedUserRootWrap(t, dsn, "u-1", "password", "PW-WRAP")

	_, err := inOneWrite(ctx, writer, func(ctx context.Context, s *Session) (bool, error) {
		return true, s.DeleteRootWrap(ctx, "u-1", RootWrapCode)
	})
	if !errors.Is(err, ErrUndeletableRootWrap) {
		t.Fatalf("err %v, want ErrUndeletableRootWrap", err)
	}

	var column *string
	if err := database.Reader.QueryRowContext(ctx,
		`SELECT "recoveryCodeWrap" FROM public."User" WHERE "id" = $1`, "u-1").Scan(&column); err != nil {
		t.Fatalf("reading the legacy column: %v", err)
	}
	if column == nil || *column != "LEGACY-WRAP" {
		t.Errorf("legacy column %v, want it untouched: a refused delete must change nothing", column)
	}
}

// The permitted deletion: the password wrap, with the code wrap left behind it.
func TestDeleteRootWrapRemovesThePasswordWrap(t *testing.T) {
	writer, database, dsn, ctx := newFixture(t, "rootwrap_delete_password")
	provisionedUser(t, dsn, "u-1")
	dbtest.SeedUserRootWrap(t, dsn, "u-1", "code", "LEGACY-WRAP")
	dbtest.SeedUserRootWrap(t, dsn, "u-1", "password", "PW-WRAP")

	if _, err := inOneWrite(ctx, writer, func(ctx context.Context, s *Session) (bool, error) {
		return true, s.DeleteRootWrap(ctx, "u-1", RootWrapPassword)
	}); err != nil {
		t.Fatalf("DeleteRootWrap: %v", err)
	}

	repo := newRepositoryOver(t, dsn)
	wraps, err := repo.RootWraps(ctx, "u-1")
	if err != nil {
		t.Fatalf("RootWraps: %v", err)
	}
	if len(wraps) != 1 || wraps[0].Kind != RootWrapCode {
		t.Errorf("wraps %+v, want only the code wrap", wraps)
	}
	// Untouched: the column only ever holds a code wrap, so a password delete has nothing to pair.
	var column string
	if err := database.Reader.QueryRowContext(ctx,
		`SELECT "recoveryCodeWrap" FROM public."User" WHERE "id" = $1`, "u-1").Scan(&column); err != nil {
		t.Fatalf("reading the legacy column: %v", err)
	}
	if column != "LEGACY-WRAP" {
		t.Errorf("legacy column %q, want it untouched", column)
	}
}

// Rotating the recovery code must reach the *table*, not only the legacy column.
//
// This is a regression the read-through introduced and it is worth naming precisely. `RootWraps`
// prefers the table, so an update touching only the column leaves the pre-migration wrap winning:
// the relay keeps answering the old wrap, the code the user has just written down opens nothing,
// and the only symptom arrives the day they try to recover with it -- which is the day they had
// already run out of other options.
func TestReplacingTheCodeWrapReachesTheRootWrapTable(t *testing.T) {
	writer, _, dsn, ctx := newFixture(t, "rootwrap_rotation_pair")
	provisionedUser(t, dsn, "u-1")
	dbtest.SeedUserRootWrap(t, dsn, "u-1", "code", "OLD-WRAP")

	if _, err := inOneWrite(ctx, writer, func(ctx context.Context, s *Session) (bool, error) {
		return true, s.ReplaceUserRecoveryCodeWrap(ctx, "u-1", "ROTATED")
	}); err != nil {
		t.Fatalf("ReplaceUserRecoveryCodeWrap: %v", err)
	}

	repo := newRepositoryOver(t, dsn)
	wraps, err := repo.RootWraps(ctx, "u-1")
	if err != nil {
		t.Fatalf("RootWraps: %v", err)
	}
	if len(wraps) != 1 || wraps[0].Wrap != "ROTATED" {
		t.Errorf("wraps %+v, want the rotated wrap: the new code would otherwise open nothing", wraps)
	}
}

// A kind that is not in the table's CHECK must be refused by the database rather than stored,
// because an unrecognised kind reads as "this user has no password wrap" -- which is the tier
// claim, silently wrong.
func TestUpsertRootWrapRefusesAnUnknownKind(t *testing.T) {
	writer, _, dsn, ctx := newFixture(t, "rootwrap_badkind")
	provisionedUser(t, dsn, "u-1")

	_, err := inOneWrite(ctx, writer, func(ctx context.Context, s *Session) (bool, error) {
		return true, s.UpsertRootWrap(ctx, "u-1", RootWrapKind("hardware"), "W", false)
	})
	if err == nil {
		t.Fatal("an unknown kind was stored; UserRootWrap_kind_check should have refused it")
	}
}
