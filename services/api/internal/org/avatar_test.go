package org

import (
	"context"
	"errors"
	"testing"

	"github.com/AlayaCapybara/gear-cadre/services/api/internal/dbtest"
)

/*
The avatar read and the constraint underneath it.

Two layers for one rule -- "the trio is set or it is not" -- and both are here because they fail
differently. The CHECK is what stops a row like that being written at all; the read is what stops one
being *served* if a future writer, a hand-run UPDATE or a restored backup produces one anyway. A test
of either alone reads as belt-and-braces; together they are the two halves of one guarantee.
*/

// The all-or-none check refuses a half-set trio, whether the missing half is NULL or empty.
//
// The empty-string arm is the one worth writing down. The first version of this constraint spelled
// its non-empty branch as `octet_length(...) > 0 AND length("avatarMime") > 0 AND ...` with no
// IS NOT NULL conjuncts -- and `length(NULL)` is NULL, while a CHECK that evaluates to NULL
// **passes**. So bytes beside a NULL mime satisfied it by being *unknown* rather than by being
// valid, which is exactly the row org.Repository.UserAvatar would have served with a blank
// Content-Type and an `ETag: ""` that every conditional request matches.
func TestTheAvatarTrioIsAllOrNothing(t *testing.T) {
	f := newFixture(t, "avatar_constraint")
	dbtest.SeedUser(t, f.dsn, "u1", "One", "one@example.test")
	conn := fixtureConn(t, f.dsn)

	png := []byte("not really a png")
	for _, bad := range []struct {
		what string
		data any
		mime any
		vers any
	}{
		{"bytes with a NULL mime", png, nil, "v1"},
		{"bytes with an empty mime", png, "", "v1"},
		{"bytes with a NULL version", png, "image/png", nil},
		{"bytes with an empty version", png, "image/png", ""},
		{"a mime with no bytes", nil, "image/png", "v1"},
		{"zero-length bytes with the rest set", []byte{}, "image/png", "v1"},
	} {
		_, err := conn.ExecContext(context.Background(),
			`UPDATE public."User" SET "avatarData" = $2, "avatarMime" = $3, "avatarVersion" = $4
			   WHERE "id" = $1`,
			"u1", bad.data, bad.mime, bad.vers)
		if err == nil {
			t.Errorf("the database accepted %s", bad.what)
		}
	}

	// And the two shapes it must accept, so the test above cannot pass by refusing everything.
	if _, err := conn.ExecContext(context.Background(),
		`UPDATE public."User" SET "avatarData" = $2, "avatarMime" = $3, "avatarVersion" = $4
		   WHERE "id" = $1`,
		"u1", png, "image/png", "v1"); err != nil {
		t.Fatalf("the database refused a complete trio: %v", err)
	}
	if _, err := conn.ExecContext(context.Background(),
		`UPDATE public."User" SET "avatarData" = NULL, "avatarMime" = NULL, "avatarVersion" = NULL
		   WHERE "id" = $1`,
		"u1"); err != nil {
		t.Fatalf("the database refused a cleared trio: %v", err)
	}
}

// The read refuses a half-set row on its own account, without leaning on the constraint.
//
// The constraint is dropped for the length of this case, which is the only way to produce the row:
// that is the point rather than a workaround. `UserAvatar`'s guard exists for the state the CHECK is
// not there to prevent -- an older row from before migration 00010's hardening, a restore, a
// migration run out of order -- and a guard that is only ever exercised behind a constraint that
// makes it unreachable has never been tested at all.
func TestUserAvatarRefusesAHalfSetRowEvenWithoutTheConstraint(t *testing.T) {
	f := newFixture(t, "avatar_half_set")
	dbtest.SeedUser(t, f.dsn, "u1", "One", "one@example.test")
	conn := fixtureConn(t, f.dsn)
	if _, err := conn.ExecContext(f.ctx,
		`ALTER TABLE public."User" DROP CONSTRAINT "User_avatar_all_or_none"`); err != nil {
		t.Fatalf("cannot drop the constraint this case is behind: %v", err)
	}

	for _, bad := range []struct {
		what string
		mime any
		vers any
	}{
		{"an empty mime", "", "v1"},
		{"an empty version", "image/png", ""},
		{"a NULL mime", nil, "v1"},
		{"a NULL version", "image/png", nil},
	} {
		if _, err := conn.ExecContext(f.ctx,
			`UPDATE public."User" SET "avatarData" = $2, "avatarMime" = $3, "avatarVersion" = $4
			   WHERE "id" = $1`,
			"u1", []byte("not really a png"), bad.mime, bad.vers); err != nil {
			t.Fatalf("cannot write a row with %s: %v", bad.what, err)
		}
		if _, err := f.repo.UserAvatar(f.ctx, "u1"); !errors.Is(err, ErrNotFound) {
			t.Errorf("UserAvatar served a row with %s (err = %v), want ErrNotFound", bad.what, err)
		}
	}

	// The complete row still reads, so the loop above is not passing by refusing everything.
	dbtest.SeedUserAvatar(t, f.dsn, "u1", []byte("not really a png"), "image/png", "v1")
	avatar, err := f.repo.UserAvatar(f.ctx, "u1")
	if err != nil {
		t.Fatalf("UserAvatar refused a complete row: %v", err)
	}
	if avatar.Mime != "image/png" || avatar.Version != "v1" || len(avatar.Data) == 0 {
		t.Errorf("avatar = %+v, want the seeded trio", avatar)
	}
}
