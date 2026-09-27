package accounts

import (
	"testing"
	"time"

	"github.com/AlayaGear/gear-cadre/services/api/internal/dbtest"
)

// #880 review: accounts the sweep cannot delete (they own something) must not hold it in place.
// With a batch of one, two such accounts come first; the eligible one after them is still reached.
func TestTheSweepStepsPastAccountsItCannotDelete(t *testing.T) {
	writer, database, dsn, ctx := newWriter(t, "unverified_sweep_cursor")
	for i, id := range []string{"u-owns-1", "u-owns-2", "u-free"} {
		dbtest.SeedUser(t, dsn, id, id, id+"@example.com")
		if _, err := database.Writer.ExecContext(ctx,
			`UPDATE public."User" SET "emailVerifiedAt" = NULL, "createdAt" = now() - make_interval(hours => 30 - $2) WHERE "id" = $1`,
			id, i); err != nil {
			t.Fatal(err)
		}
	}
	dbtest.SeedDevice(t, dsn, "d-1", "u-owns-1", "pk-1", "cli", "a", false)
	dbtest.SeedDevice(t, dsn, "d-2", "u-owns-2", "pk-2", "cli", "b", false)

	done := make(chan struct{})
	var deleted int
	var err error
	go func() { deleted, err = sweepExpiredUnverified(ctx, writer, time.Now(), 1); close(done) }()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("the sweep did not finish: it is re-reading the accounts it cannot delete")
	}
	if err != nil {
		t.Fatal(err)
	}
	if deleted != 1 {
		t.Errorf("the sweep deleted %d accounts, want the one that owns nothing", deleted)
	}
}
