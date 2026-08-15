package org

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/AlayaCapybara/gear-cadre/packages/api/internal/dbtest"
)

// seedTwoWorkspaces is the containment tests' world: two workspaces with the same manager.
func seedTwoWorkspaces(t *testing.T, f *fixture) {
	t.Helper()
	dbtest.SeedUser(t, f.dsn, "u1", "One", "one@example.com")
	dbtest.SeedWorkspace(t, f.dsn, "w1", "Mine")
	dbtest.SeedWorkspace(t, f.dsn, "w2", "Theirs")
	dbtest.SeedWorkspaceMember(t, f.dsn, "w1", "u1", "owner")
}

func TestCreateAndListAuthKeys(t *testing.T) {
	f := afterTheCutover(t, "ak_create")
	seedTwoWorkspaces(t, f)
	expires := futureTime()

	f.write(t, func(ctx context.Context, s *Session) error {
		key, err := s.CreateAuthKey(ctx, NewAuthKey{
			TokenHash:       "hash-1",
			WorkspaceID:     "w1",
			CreatedByUserID: "u1",
			Role:            RoleMember,
			Name:            "CI",
			MaxUses:         3,
			ExpiresAt:       expires,
		})
		if err != nil {
			return err
		}
		if key.ID == "" || key.Uses != 0 || key.MaxUses != 3 || key.RevokedAt.Valid {
			t.Errorf("created = %+v", key)
		}
		_, err = s.CreateAuthKey(ctx, NewAuthKey{
			TokenHash: "hash-2", WorkspaceID: "w2", CreatedByUserID: "u1",
			Role: RoleViewer, Name: "Theirs", MaxUses: 1, ExpiresAt: expires,
		})
		return err
	})

	keys, err := f.repo.ListAuthKeys(f.ctx, "w1")
	if err != nil {
		t.Fatalf("ListAuthKeys: %v", err)
	}
	if len(keys) != 1 || keys[0].Name != "CI" {
		t.Fatalf("keys = %+v, want only workspace w1's", keys)
	}
	if keys[0].TokenHash == "" {
		t.Error("the token hash did not come back; `revokeAuthKey`'s caller needs the row, and " +
			"the hash is the row's identity for the enrolment path")
	}
}

// **The containment test, and the one §C-7 calls the highest-probability porting hole in the whole
// document.**
//
// `revokeAuthKey` (`store-prisma.ts:2088`) is `updateMany where: {id}` with no workspace
// predicate; the only thing stopping a manager of workspace A revoking workspace B's key is a
// list-scan at `app.ts:1564`. A natural Go repository -- `RevokeAuthKey(ctx, keyID)` -- reproduces
// the store and drops the guard, and the resulting method looks complete.
func TestRevokeAuthKeyRefusesAKeyFromAnotherWorkspace(t *testing.T) {
	f := afterTheCutover(t, "ak_containment")
	seedTwoWorkspaces(t, f)
	dbtest.SeedAuthKey(t, f.dsn, "k_theirs", "hash-theirs", "w2", "u1", "member", "Theirs",
		1, 0, futureTime(), nil)

	now := time.Now()
	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		return s.RevokeAuthKey(ctx, "w1", "k_theirs", now)
	})
	if !errors.Is(err, ErrNotFound) {
		t.Fatalf("revoking another workspace's key: error is %v, want ErrNotFound", err)
	}
	if n := countRows(t, f.dsn,
		`SELECT count(*) FROM public."AuthKey" WHERE "id" = 'k_theirs' AND "revokedAt" IS NULL`); n != 1 {
		t.Error("a manager of one workspace revoked another workspace's auth key: the workspace " +
			"predicate is missing from RevokeAuthKey")
	}

	// The same call from the owning workspace works, so the refusal above is containment and not
	// an unconditional failure.
	f.write(t, func(ctx context.Context, s *Session) error {
		return s.RevokeAuthKey(ctx, "w2", "k_theirs", now)
	})
	if n := countRows(t, f.dsn,
		`SELECT count(*) FROM public."AuthKey" WHERE "id" = 'k_theirs' AND "revokedAt" IS NOT NULL`); n != 1 {
		t.Error("the owning workspace's revocation did not land")
	}
}

// A key that does not exist and a key in another workspace produce the **same** answer. §C-8
// records that the concealment on these routes is uniform precisely so a probe cannot enumerate
// ids across a tenancy boundary; two sentinels here would hand that oracle back to every caller.
func TestRevokeAuthKeyConcealsWhetherTheKeyExists(t *testing.T) {
	f := afterTheCutover(t, "ak_conceal")
	seedTwoWorkspaces(t, f)
	dbtest.SeedAuthKey(t, f.dsn, "k_theirs", "hash-theirs", "w2", "u1", "member", "Theirs",
		1, 0, futureTime(), nil)

	now := time.Now()
	real := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		return s.RevokeAuthKey(ctx, "w1", "k_theirs", now)
	})
	ghost := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		return s.RevokeAuthKey(ctx, "w1", "k_does_not_exist", now)
	})
	if !errors.Is(real, ErrNotFound) || !errors.Is(ghost, ErrNotFound) {
		t.Fatalf("errors are %v and %v, want both ErrNotFound", real, ghost)
	}
}

// The credential preconditions, which are authorization and not bookkeeping: a key is claimable
// only while it is unrevoked, unexpired, and under its use bound.
func TestIncrementAuthKeyUsesEnforcesTheCredentialPreconditions(t *testing.T) {
	f := afterTheCutover(t, "ak_preconditions")
	seedTwoWorkspaces(t, f)
	revoked := time.Now()
	dbtest.SeedAuthKey(t, f.dsn, "k_live", "h1", "w1", "u1", "member", "Live", 2, 0, futureTime(), nil)
	dbtest.SeedAuthKey(t, f.dsn, "k_revoked", "h2", "w1", "u1", "member", "Revoked", 5, 0, futureTime(), &revoked)
	dbtest.SeedAuthKey(t, f.dsn, "k_expired", "h3", "w1", "u1", "member", "Expired", 5, 0, pastTime(), nil)
	dbtest.SeedAuthKey(t, f.dsn, "k_spent", "h4", "w1", "u1", "member", "Spent", 1, 1, futureTime(), nil)
	dbtest.SeedAuthKey(t, f.dsn, "k_unlimited", "h5", "w1", "u1", "member", "Unlimited", 0, 99, futureTime(), nil)

	// The live key claims twice and then refuses, because `maxUses` is 2.
	f.write(t, func(ctx context.Context, s *Session) error {
		for want := 1; want <= 2; want++ {
			key, err := s.IncrementAuthKeyUses(ctx, "k_live", time.Now())
			if err != nil {
				return err
			}
			if key.Uses != want {
				t.Errorf("uses = %d after claim %d, want %d", key.Uses, want, want)
			}
		}
		return nil
	})
	for _, refused := range []string{"k_live", "k_revoked", "k_expired", "k_spent"} {
		err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
			_, err := s.IncrementAuthKeyUses(ctx, refused, time.Now())
			return err
		})
		if !errors.Is(err, ErrNotFound) {
			t.Errorf("claiming %s: error is %v, want ErrNotFound", refused, err)
		}
	}

	// `maxUses = 0` is unlimited, not "already spent". Getting that backwards would make the
	// unbounded key the one credential nobody can use.
	f.write(t, func(ctx context.Context, s *Session) error {
		key, err := s.IncrementAuthKeyUses(ctx, "k_unlimited", time.Now())
		if err != nil {
			return err
		}
		if key.Uses != 100 {
			t.Errorf("uses = %d, want 100", key.Uses)
		}
		return nil
	})
}

// Two enrolments racing a `maxUses: 1` key must not both succeed. The claim is a single
// conditional UPDATE, so the second transaction blocks on the row lock and then re-checks its
// qualification against the committed row -- where a read-then-write let both observe `uses = 0`
// and both write `uses = 1`, and "single-use" held only for callers who arrived one at a time.
func TestTwoConcurrentClaimsOfASingleUseKeyCannotBothSucceed(t *testing.T) {
	f := afterTheCutover(t, "ak_race")
	seedTwoWorkspaces(t, f)
	dbtest.SeedAuthKey(t, f.dsn, "k1", "h1", "w1", "u1", "member", "Once", 1, 0, futureTime(), nil)

	first := make(chan struct{})
	release := make(chan struct{})
	results := make(chan error, 2)
	go func() {
		results <- f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
			_, err := s.IncrementAuthKeyUses(ctx, "k1", time.Now())
			close(first)
			<-release
			return err
		})
	}()
	<-first
	go func() {
		results <- f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
			_, err := s.IncrementAuthKeyUses(ctx, "k1", time.Now())
			return err
		})
	}()
	// Give the second claim time to reach the row lock before the first commits.
	time.Sleep(200 * time.Millisecond)
	close(release)

	var succeeded, refused int
	for i := 0; i < 2; i++ {
		switch err := <-results; {
		case err == nil:
			succeeded++
		case errors.Is(err, ErrNotFound):
			refused++
		default:
			t.Fatalf("unexpected error: %v", err)
		}
	}
	if succeeded != 1 || refused != 1 {
		t.Errorf("%d claims succeeded and %d were refused, want 1 and 1: a `maxUses: 1` "+
			"credential enrolled twice", succeeded, refused)
	}
}

func TestFindAuthKeyByHashReadsOnTheWriteTransaction(t *testing.T) {
	f := afterTheCutover(t, "ak_by_hash")
	seedTwoWorkspaces(t, f)
	dbtest.SeedAuthKey(t, f.dsn, "k1", "the-hash", "w1", "u1", "member", "CI", 1, 0, futureTime(), nil)

	f.write(t, func(ctx context.Context, s *Session) error {
		key, err := s.FindAuthKeyByHash(ctx, "the-hash")
		if err != nil {
			return err
		}
		if key.ID != "k1" || key.WorkspaceID != "w1" || key.Role != RoleMember {
			t.Errorf("key = %+v", key)
		}
		if _, err := s.FindAuthKeyByHash(ctx, "no-such-hash"); !errors.Is(err, ErrNotFound) {
			t.Errorf("error is %v, want ErrNotFound", err)
		}
		return nil
	})
}

// --- invites --------------------------------------------------------------------------------

// The code is a bearer secret, so a collision is retried rather than surfaced as a 500
// (`store-prisma.ts:1968`). What makes it work here and not over there is `ON CONFLICT DO
// NOTHING`: a raised 23505 aborts the whole Postgres transaction, so a retry after a bare INSERT
// would fail with "current transaction is aborted" and the retry loop would be decorative.
func TestCreateWorkspaceInviteRetriesOnACodeCollision(t *testing.T) {
	f := afterTheCutover(t, "inv_retry")
	seedTwoWorkspaces(t, f)
	dbtest.SeedWorkspaceInvite(t, f.dsn, "COLLIDE", "w1", "member", "u1", futureTime(), "")

	attempts := 0
	f.writer.inviteCode = func() (string, error) {
		attempts++
		if attempts <= 2 {
			return "COLLIDE", nil
		}
		return "UNIQUE1", nil
	}

	f.write(t, func(ctx context.Context, s *Session) error {
		invite, err := s.CreateWorkspaceInvite(ctx, NewInvite{
			WorkspaceID: "w1", Role: RoleMember, CreatedByUserID: "u1", ExpiresAt: futureTime(),
		})
		if err != nil {
			return err
		}
		if invite.Code != "UNIQUE1" {
			t.Errorf("code %q, want UNIQUE1", invite.Code)
		}
		return nil
	})
	if attempts != 3 {
		t.Errorf("%d attempts, want 3", attempts)
	}
	// The transaction survived two collisions and committed, which is the property `DO NOTHING`
	// buys and a raised 23505 would have destroyed.
	if n := countRows(t, f.dsn, `SELECT count(*) FROM public."WorkspaceInvite" WHERE "code" = 'UNIQUE1'`); n != 1 {
		t.Errorf("the invite did not commit (%d rows)", n)
	}
}

func TestCreateWorkspaceInviteGivesUpAfterTheAttemptLimit(t *testing.T) {
	f := afterTheCutover(t, "inv_give_up")
	seedTwoWorkspaces(t, f)
	dbtest.SeedWorkspaceInvite(t, f.dsn, "COLLIDE", "w1", "member", "u1", futureTime(), "")

	attempts := 0
	f.writer.inviteCode = func() (string, error) {
		attempts++
		return "COLLIDE", nil
	}

	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		_, err := s.CreateWorkspaceInvite(ctx, NewInvite{
			WorkspaceID: "w1", Role: RoleMember, CreatedByUserID: "u1", ExpiresAt: futureTime(),
		})
		return err
	})
	if err == nil {
		t.Fatal("a generator that always collides must fail rather than loop forever")
	}
	if attempts != inviteCodeAttempts {
		t.Errorf("%d attempts, want %d", attempts, inviteCodeAttempts)
	}
}

// A real code is minted from the relay's alphabet, so an invite issued by either service is the
// same shape of secret.
func TestGeneratedInviteCodesUseTheRelaysAlphabet(t *testing.T) {
	seen := map[string]bool{}
	for i := 0; i < 64; i++ {
		code, err := generateInviteCode()
		if err != nil {
			t.Fatalf("generateInviteCode: %v", err)
		}
		if len(code) != inviteCodeLength {
			t.Fatalf("code %q is %d characters, want %d", code, len(code), inviteCodeLength)
		}
		for _, r := range code {
			if !strings.ContainsRune(inviteAlphabet, r) {
				t.Fatalf("code %q contains %q, which is outside the alphabet", code, r)
			}
		}
		seen[code] = true
	}
	if len(seen) < 60 {
		t.Errorf("only %d distinct codes out of 64; the generator is not random enough to be a "+
			"bearer secret", len(seen))
	}
}

// Consumption is single-use and adds the membership, in one transaction.
func TestConsumeWorkspaceInviteIsSingleUseAndAddsTheMembership(t *testing.T) {
	f := afterTheCutover(t, "inv_consume")
	seedTwoWorkspaces(t, f)
	dbtest.SeedUser(t, f.dsn, "u2", "Two", "two@example.com")
	dbtest.SeedWorkspaceInvite(t, f.dsn, "CODE1", "w1", "member", "u1", futureTime(), "")

	now := time.Now()
	f.write(t, func(ctx context.Context, s *Session) error {
		invite, err := s.ConsumeWorkspaceInvite(ctx, "CODE1", "u2", now)
		if err != nil {
			return err
		}
		if invite.WorkspaceID != "w1" || invite.Role != RoleMember {
			t.Errorf("invite = %+v", invite)
		}
		if invite.UsedByUserID.String != "u2" {
			t.Errorf("usedByUserId = %+v, want u2: the row must come back *after* the claim",
				invite.UsedByUserID)
		}
		return nil
	})

	memberships, err := f.repo.ListWorkspacesForUser(f.ctx, "u2")
	if err != nil {
		t.Fatalf("ListWorkspacesForUser: %v", err)
	}
	if len(memberships) != 1 || memberships[0].Role != RoleMember {
		t.Fatalf("memberships = %+v, want one `member` row", memberships)
	}

	// Second redemption, by anybody.
	dbtest.SeedUser(t, f.dsn, "u3", "Three", "three@example.com")
	err = f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		_, err := s.ConsumeWorkspaceInvite(ctx, "CODE1", "u3", time.Now())
		return err
	})
	if !errors.Is(err, ErrNotFound) {
		t.Errorf("redeeming a spent invite: error is %v, want ErrNotFound", err)
	}
	if n := countRows(t, f.dsn, `SELECT count(*) FROM public."WorkspaceMember" WHERE "userId" = 'u3'`); n != 0 {
		t.Error("a spent invite still granted a membership")
	}
}

// An invite whose stored role is not redeemable is refused **without being burned**. The role
// check comes before the claim for that reason (`store-prisma.ts:1997`): burning it would destroy
// evidence and would let anyone who can guess a code invalidate an invite they cannot use.
//
// `owner` is the case the mint-time bound exists to prevent, and the reason redemption re-checks
// is that a stored row is not evidence the bound was in force when it was written.
func TestConsumeWorkspaceInviteClampsToRedeemableRolesWithoutBurningTheCode(t *testing.T) {
	f := afterTheCutover(t, "inv_clamp")
	seedTwoWorkspaces(t, f)
	dbtest.SeedUser(t, f.dsn, "u2", "Two", "two@example.com")
	dbtest.SeedWorkspaceInvite(t, f.dsn, "OWNERCODE", "w1", "owner", "u1", futureTime(), "")
	dbtest.SeedWorkspaceInvite(t, f.dsn, "WEIRDCODE", "w1", "superuser", "u1", futureTime(), "")

	for _, code := range []string{"OWNERCODE", "WEIRDCODE"} {
		err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
			_, err := s.ConsumeWorkspaceInvite(ctx, code, "u2", time.Now())
			return err
		})
		if !errors.Is(err, ErrNotFound) {
			t.Errorf("redeeming %s: error is %v, want ErrNotFound", code, err)
		}
		if n := countRows(t, f.dsn,
			`SELECT count(*) FROM public."WorkspaceInvite" WHERE "code" = $1 AND "usedByUserId" IS NULL`,
			code); n != 1 {
			t.Errorf("refusing %s burned it; an invite that can never be redeemed must not be "+
				"spent by refusing it", code)
		}
	}
	if n := countRows(t, f.dsn, `SELECT count(*) FROM public."WorkspaceMember" WHERE "userId" = 'u2'`); n != 0 {
		t.Error("a non-redeemable invite granted a membership")
	}
}

func TestConsumeWorkspaceInviteRefusesAnExpiredCode(t *testing.T) {
	f := afterTheCutover(t, "inv_expired")
	seedTwoWorkspaces(t, f)
	dbtest.SeedUser(t, f.dsn, "u2", "Two", "two@example.com")
	dbtest.SeedWorkspaceInvite(t, f.dsn, "OLDCODE", "w1", "member", "u1", pastTime(), "")

	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		_, err := s.ConsumeWorkspaceInvite(ctx, "OLDCODE", "u2", time.Now())
		return err
	})
	if !errors.Is(err, ErrNotFound) {
		t.Errorf("error is %v, want ErrNotFound", err)
	}
	if n := countRows(t, f.dsn, `SELECT count(*) FROM public."WorkspaceMember" WHERE "userId" = 'u2'`); n != 0 {
		t.Error("an expired invite granted a membership")
	}
}

// Redemption never rewrites a role the user already holds. A `viewer` invite handed to the
// workspace owner must not demote them -- that is a role change performed by whoever holds a
// bearer secret rather than by a manager.
func TestConsumeWorkspaceInviteNeverRewritesAnExistingRole(t *testing.T) {
	f := afterTheCutover(t, "inv_no_rewrite")
	seedTwoWorkspaces(t, f)
	dbtest.SeedWorkspaceInvite(t, f.dsn, "DEMOTE", "w1", "viewer", "u1", futureTime(), "")

	f.write(t, func(ctx context.Context, s *Session) error {
		_, err := s.ConsumeWorkspaceInvite(ctx, "DEMOTE", "u1", time.Now())
		return err
	})

	var role string
	if err := fixtureConn(t, f.dsn).QueryRowContext(f.ctx,
		`SELECT "role" FROM public."WorkspaceMember" WHERE "workspaceId" = 'w1' AND "userId" = 'u1'`).
		Scan(&role); err != nil {
		t.Fatalf("reading the membership: %v", err)
	}
	if role != "owner" {
		t.Errorf("role %q, want owner: a redeemed invite demoted the workspace owner", role)
	}
}

// A refused consumption must leave the code unspent *and* leave no membership -- the claim and
// the membership are one transaction, so a failure between them cannot produce a burned code that
// granted nothing.
func TestAFailedInviteConsumptionLeavesTheCodeUnspent(t *testing.T) {
	f := afterTheCutover(t, "inv_atomic")
	seedTwoWorkspaces(t, f)
	dbtest.SeedWorkspaceInvite(t, f.dsn, "CODE1", "w1", "member", "u1", futureTime(), "")

	// The membership insert fails: `WorkspaceMember_userId_fkey` has no row for this user.
	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		_, err := s.ConsumeWorkspaceInvite(ctx, "CODE1", "u_ghost", time.Now())
		return err
	})
	if err == nil {
		t.Fatal("consuming an invite for a user that does not exist must fail")
	}
	if n := countRows(t, f.dsn,
		`SELECT count(*) FROM public."WorkspaceInvite" WHERE "code" = 'CODE1' AND "usedByUserId" IS NULL`); n != 1 {
		t.Error("the code was burned by a consumption that granted nothing")
	}
}
