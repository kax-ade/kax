package recovery

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

// #872: switching to secure tier is recorded, and only the user's explicit switch back may put a
// password wrap on the account again -- the automatic adoption a password sign-in performs is
// refused, from any client.
func TestAChosenSecureTierSurvivesAnAutomaticPasswordWrap(t *testing.T) {
	writer, database, dsn, ctx := newFixture(t, "rootwrap_tier_choice")
	provisionedUser(t, dsn, "u-1")
	dbtest.SeedUserRootWrap(t, dsn, "u-1", "code", "LEGACY-WRAP")
	dbtest.SeedUserRootWrap(t, dsn, "u-1", "password", "PW-WRAP")
	repo := NewRepository(database.Reader)
	write := func(f func(ctx context.Context, s *Session) error) error {
		_, err := inOneWrite(ctx, writer, func(ctx context.Context, s *Session) (bool, error) { return true, f(ctx, s) })
		return err
	}
	chosen := func() bool {
		t.Helper()
		got, err := repo.SecureTierChosen(ctx, "u-1")
		if err != nil {
			t.Fatal(err)
		}
		return got
	}

	if chosen() {
		t.Fatal("a normal-tier account reads as having chosen secure tier")
	}
	// Normal tier: the heal (re-sealing the password wrap) is an ordinary write.
	if err := write(func(ctx context.Context, s *Session) error {
		return s.UpsertRootWrap(ctx, "u-1", RootWrapPassword, "PW-HEALED", false)
	}); err != nil {
		t.Fatalf("re-sealing the password wrap of a normal-tier account: %v", err)
	}

	// The switch to secure tier.
	if err := write(func(ctx context.Context, s *Session) error {
		return s.DeleteRootWrap(ctx, "u-1", RootWrapPassword)
	}); err != nil {
		t.Fatalf("DeleteRootWrap: %v", err)
	}
	if !chosen() {
		t.Fatal("dropping the password wrap did not record the choice of secure tier")
	}

	// A password sign-in's automatic adoption is refused, and nothing is written.
	err := write(func(ctx context.Context, s *Session) error {
		return s.UpsertRootWrap(ctx, "u-1", RootWrapPassword, "PW-AUTO", false)
	})
	if !errors.Is(err, ErrSecureTierChosen) {
		t.Fatalf("an automatic password wrap on a secure-tier account returned %v, want ErrSecureTierChosen", err)
	}
	wraps, err := repo.RootWraps(ctx, "u-1")
	if err != nil {
		t.Fatal(err)
	}
	if !SecureTier(wraps) {
		t.Fatal("the refused write left a password wrap behind")
	}
	// The choice does not affect the code wrap.
	if err := write(func(ctx context.Context, s *Session) error {
		return s.UpsertRootWrap(ctx, "u-1", RootWrapCode, "CODE-ROTATED", false)
	}); err != nil {
		t.Fatalf("rotating the code wrap of a secure-tier account: %v", err)
	}

	// The explicit switch back is accepted, and clears the choice.
	if err := write(func(ctx context.Context, s *Session) error {
		return s.UpsertRootWrap(ctx, "u-1", RootWrapPassword, "PW-CHOSEN", true)
	}); err != nil {
		t.Fatalf("the explicit switch to normal tier: %v", err)
	}
	if chosen() {
		t.Error("switching back to normal tier left the secure-tier choice recorded")
	}
}

// The database refuses it too (migration 00018's trigger), so a writer that predates the Go check
// -- an old replica mid-deploy, or a path added later -- cannot put a password wrap back either.
func TestTheDatabaseRefusesAPasswordWrapOnASecureTierAccount(t *testing.T) {
	_, database, dsn, ctx := newFixture(t, "rootwrap_tier_trigger")
	provisionedUser(t, dsn, "u-1")
	dbtest.SeedUserRootWrap(t, dsn, "u-1", "code", "LEGACY-WRAP")
	if _, err := database.Writer.ExecContext(ctx,
		`UPDATE public."User" SET "secureTierChosenAt" = CURRENT_TIMESTAMP WHERE "id" = 'u-1'`); err != nil {
		t.Fatal(err)
	}
	_, err := database.Writer.ExecContext(ctx,
		`INSERT INTO public."UserRootWrap" ("userId", kind, wrap) VALUES ('u-1', 'password', 'OLD-WRITER')`)
	if err == nil || !strings.Contains(err.Error(), "secure tier") {
		t.Errorf("a raw password-wrap insert on a secure-tier account returned %v, want the trigger's refusal", err)
	}
	// The code wrap is not the trigger's business.
	if _, err := database.Writer.ExecContext(ctx,
		`UPDATE public."UserRootWrap" SET wrap = 'CODE-2' WHERE "userId" = 'u-1' AND kind = 'code'`); err != nil {
		t.Errorf("updating the code wrap of a secure-tier account: %v", err)
	}
}
