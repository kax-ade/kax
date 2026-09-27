package org

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

// TestTheMachineCountHoldsTheOwnersLock is what makes the quota a bound: while one transaction has
// counted an account's machines, another cannot count them until it ends -- so two enrolments for
// one account cannot both see room for the last machine. Deterministic, unlike a race between two
// requests: the second count is given a short deadline and must hit it.
func TestTheMachineCountHoldsTheOwnersLock(t *testing.T) {
	f := newFixture(t, "org_machine_count_lock")
	dbtest.SeedUser(t, f.dsn, "u-1", "One", "one@example.com")
	dbtest.SeedMachine(t, f.dsn, "m-1", "pk-1", "box", "u-1", "")

	err := f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		if n, err := s.OwnedMachinesLocked(ctx, "u-1"); err != nil || n != 1 {
			t.Fatalf("first count: %d, %v; want 1", n, err)
		}
		blocked, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
		defer cancel()
		second := f.writer.Do(blocked, func(ctx context.Context, other *Session) error {
			_, err := other.OwnedMachinesLocked(ctx, "u-1")
			return err
		})
		if second == nil {
			t.Fatal("a second count went through while the first transaction held the owner's lock")
		}
		if !errors.Is(second, context.DeadlineExceeded) && blocked.Err() == nil {
			t.Fatalf("the second count failed for another reason: %v", second)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("first transaction: %v", err)
	}

	// And it does not block an unrelated insert that merely references the user.
	err = f.writer.Do(f.ctx, func(ctx context.Context, s *Session) error {
		if _, err := s.OwnedMachinesLocked(ctx, "u-1"); err != nil {
			return err
		}
		insert, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if _, err := fixtureConn(t, f.dsn).ExecContext(insert,
			`INSERT INTO public."Device" ("id", "userId", "publicKey", "kind", "name") VALUES ('d-x', 'u-1', 'pk-x', 'cli', 'x')`); err != nil {
			t.Errorf("a device insert for the user was blocked by the count's lock: %v", err)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
